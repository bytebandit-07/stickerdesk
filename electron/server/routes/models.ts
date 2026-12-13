import { Router, Request, Response } from 'express';
import { ChildProcess, fork } from 'child_process';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import log from 'electron-log/main';
import { z } from 'zod';
import { getModelsDir } from '../db';
import type {
  WorkerRequestMessage,
  WorkerResponseMessage,
  InferSuccessResponse,
} from '../bgWorker';

export const modelsRouter = Router();

const bgLog = log.scope('BackgroundRemoval');

export const MODEL_ID = 'onnx-community/BiRefNet-ONNX';
export const MODEL_DTYPE = 'fp16' as const;
export const MODEL_FILE = 'onnx/model_fp16.onnx' as const;
export const REQUIRED_FILES = [
  'config.json',
  'preprocessor_config.json',
  MODEL_FILE,
] as const;

interface DownloadState {
  downloading: boolean;
  progress: number;
  currentFile: string;
  downloadedBytes: number;
  totalBytes: number;
  error: string | null;
}

const downloadState: DownloadState = {
  downloading: false,
  progress: 0,
  currentFile: '',
  downloadedBytes: 0,
  totalBytes: 0,
  error: null,
};

const RemoveBackgroundBodySchema = z.object({
  rgbBase64: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
});

interface PendingWorkerRequest {
  resolve: (res: WorkerResponseMessage) => void;
  reject: (err: Error) => void;
}

let workerProcess: ChildProcess | null = null;
let stderrTail: string[] = [];
const pendingRequests = new Map<string, PendingWorkerRequest>();

function formatError(err: unknown): { message: string; stack?: string } {
  if (err instanceof Error) {
    return { message: err.message, stack: err.stack };
  }
  return { message: String(err) };
}

function appendStderr(chunk: Buffer | string): void {
  const lines = chunk
    .toString()
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0) return;
  for (const line of lines) {
    bgLog.warn('[worker stderr]', line);
  }
  stderrTail = [...stderrTail, ...lines].slice(-20);
}

function ensureWorker(): ChildProcess {
  if (workerProcess && workerProcess.connected && !workerProcess.killed) {
    return workerProcess;
  }

  const workerScript = path.join(__dirname, '../bgWorker.js');
  stderrTail = [];
  bgLog.info('Spawning isolated background removal worker', { workerScript });

  const child = fork(workerScript, [], {
    execPath: process.execPath,
    env: {
      ...process.env,
      ELECTRON_RUN_AS_NODE: '1',
    },
    stdio: ['pipe', 'pipe', 'pipe', 'ipc'],
  });

  child.stdout?.on('data', (chunk: Buffer) => {
    const text = chunk.toString().trim();
    if (text) {
      bgLog.debug('[worker stdout]', text);
    }
  });

  child.stderr?.on('data', (chunk: Buffer) => {
    appendStderr(chunk);
  });

  child.on('message', (raw: unknown) => {
    const msg = raw as WorkerResponseMessage;
    if (!msg || typeof msg !== 'object' || !('id' in msg)) {
      return;
    }
    const pending = pendingRequests.get(msg.id);
    if (!pending) {
      return;
    }
    pendingRequests.delete(msg.id);

    if (msg.type === 'error') {
      bgLog.error('Background removal worker returned error', {
        message: msg.message,
        stack: msg.stack,
        rssMB: msg.rssMB,
        heapUsedMB: msg.heapUsedMB,
      });
      pending.reject(new Error(msg.message));
      return;
    }

    pending.resolve(msg);
  });

  const handleTerminate = (reason: string, code: number | null, signal: string | null) => {
    if (workerProcess === child) {
      workerProcess = null;
    }
    const tailText = stderrTail.join(' | ');
    if (pendingRequests.size > 0 || (code !== null && code !== 0) || signal !== null) {
      bgLog.error('Background removal worker terminated', {
        reason,
        code,
        signal,
        pendingCount: pendingRequests.size,
        stderrTail: tailText || undefined,
      });
    } else {
      bgLog.debug('Background removal worker exited cleanly', { code, signal });
    }

    const errMessage = tailText
      ? `Background removal worker exited (${reason}: code=${code}, signal=${signal}): ${tailText}`
      : `Background removal worker exited (${reason}: code=${code}, signal=${signal})`;

    for (const [id, pending] of pendingRequests.entries()) {
      pendingRequests.delete(id);
      pending.reject(new Error(errMessage));
    }
  };

  child.on('error', (err: Error) => {
    bgLog.error('Background removal worker process error', formatError(err));
    handleTerminate('error', null, null);
  });

  child.on('exit', (code, signal) => {
    handleTerminate('exit', code, signal);
  });

  workerProcess = child;
  return child;
}

function runWorkerRequest(
  payload: Omit<InferRequestMessageInput, 'id'> | { type: 'dispose' }
): Promise<WorkerResponseMessage> {
  const worker = ensureWorker();
  const id = crypto.randomUUID();
  const message: WorkerRequestMessage = { ...payload, id } as WorkerRequestMessage;

  return new Promise((resolve, reject) => {
    pendingRequests.set(id, { resolve, reject });
    worker.send(message, (err) => {
      if (err) {
        pendingRequests.delete(id);
        reject(err);
      }
    });
  });
}

interface InferRequestMessageInput {
  type: 'infer';
  id: string;
  modelPath: string;
  width: number;
  height: number;
  rgbBase64: string;
}

export function shutdownBgWorker(): void {
  if (workerProcess && !workerProcess.killed) {
    bgLog.info('Shutting down background removal worker');
    workerProcess.kill();
    workerProcess = null;
  }
}

function getModelRootDir(): string {
  return path.join(getModelsDir(), MODEL_ID);
}

function isFileInstalled(modelDir: string, relPath: string): boolean {
  const fullPath = path.join(modelDir, relPath);
  try {
    const stat = fs.statSync(fullPath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
}

function isModelInstalled(): boolean {
  const modelDir = getModelRootDir();
  return REQUIRED_FILES.every((file) => isFileInstalled(modelDir, file));
}

function getStatusPayload() {
  const installed = isModelInstalled();
  return {
    modelId: MODEL_ID,
    dtype: MODEL_DTYPE,
    installed,
    modelsDir: getModelsDir(),
    downloading: downloadState.downloading,
    progress: installed ? 100 : downloadState.progress,
    currentFile: downloadState.currentFile,
    downloadedBytes: downloadState.downloadedBytes,
    totalBytes: downloadState.totalBytes,
    error: downloadState.error,
  };
}

async function fetchContentLength(url: string): Promise<number> {
  try {
    const head = await fetch(url, { method: 'HEAD', redirect: 'follow' });
    if (!head.ok) return 0;
    const len = Number(head.headers.get('content-length') ?? '0');
    return Number.isFinite(len) && len > 0 ? len : 0;
  } catch {
    return 0;
  }
}

async function runModelDownload(): Promise<void> {
  const modelDir = getModelRootDir();
  const missingFiles = REQUIRED_FILES.filter((file) => !isFileInstalled(modelDir, file));

  if (missingFiles.length === 0) {
    downloadState.downloading = false;
    downloadState.progress = 100;
    downloadState.currentFile = '';
    downloadState.error = null;
    return;
  }

  const downloadStartMs = Date.now();
  downloadState.downloading = true;
  downloadState.progress = 0;
  downloadState.downloadedBytes = 0;
  downloadState.totalBytes = 0;
  downloadState.currentFile = '';
  downloadState.error = null;

  try {
    const fileUrls = missingFiles.map((file) => ({
      file,
      url: `https://huggingface.co/${MODEL_ID}/resolve/main/${file}`,
    }));

    const sizes = await Promise.all(fileUrls.map((item) => fetchContentLength(item.url)));
    let knownTotalBytes = sizes.reduce((sum, s) => sum + s, 0);
    downloadState.totalBytes = knownTotalBytes;

    bgLog.info('Starting local BiRefNet model download', {
      modelId: MODEL_ID,
      missingFiles,
      totalBytes: knownTotalBytes,
      modelDir,
    });

    let completedBytesOffset = 0;

    for (let i = 0; i < fileUrls.length; i++) {
      const { file, url } = fileUrls[i];
      const fileStartMs = Date.now();
      downloadState.currentFile = file;

      bgLog.info('Downloading model file', { file, url });

      const destPath = path.join(modelDir, file);
      const partPath = `${destPath}.part`;
      fs.mkdirSync(path.dirname(destPath), { recursive: true });

      const response = await fetch(url, { redirect: 'follow' });
      if (!response.ok || !response.body) {
        throw new Error(`Failed to download ${file} (HTTP ${response.status})`);
      }

      const headerLen = Number(response.headers.get('content-length') ?? '0');
      if (sizes[i] === 0 && Number.isFinite(headerLen) && headerLen > 0) {
        knownTotalBytes += headerLen;
        downloadState.totalBytes = knownTotalBytes;
      }

      let fileBytes = 0;
      const fd = fs.openSync(partPath, 'w');
      try {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value && value.byteLength > 0) {
            fs.writeSync(fd, value);
            fileBytes += value.byteLength;
            downloadState.downloadedBytes = completedBytesOffset + fileBytes;
            if (downloadState.totalBytes > 0) {
              downloadState.progress = Math.min(
                99,
                Math.round((downloadState.downloadedBytes / downloadState.totalBytes) * 100)
              );
            }
          }
        }
      } catch (err) {
        fs.closeSync(fd);
        fs.rmSync(partPath, { force: true });
        throw err;
      }

      fs.closeSync(fd);
      fs.renameSync(partPath, destPath);
      completedBytesOffset += fileBytes;

      bgLog.info('Completed model file download', {
        file,
        bytes: fileBytes,
        durationMs: Date.now() - fileStartMs,
      });
    }

    downloadState.downloadedBytes = completedBytesOffset;
    downloadState.progress = 100;
    downloadState.currentFile = '';
    downloadState.error = null;

    bgLog.info('Local BiRefNet model download finished', {
      modelId: MODEL_ID,
      totalBytes: completedBytesOffset,
      durationMs: Date.now() - downloadStartMs,
    });
  } catch (err: unknown) {
    downloadState.error = err instanceof Error ? err.message : 'Model download failed';
    bgLog.error('Local BiRefNet model download failed', {
      modelId: MODEL_ID,
      currentFile: downloadState.currentFile,
      downloadedBytes: downloadState.downloadedBytes,
      durationMs: Date.now() - downloadStartMs,
      ...formatError(err),
    });
  } finally {
    downloadState.downloading = false;
  }
}

modelsRouter.get('/status', (_req: Request, res: Response) => {
  res.json(getStatusPayload());
});

modelsRouter.post('/download', (_req: Request, res: Response) => {
  if (isModelInstalled()) {
    bgLog.debug('Download requested, but local model is already installed', { modelId: MODEL_ID });
    res.json({ ok: true, installed: true });
    return;
  }
  if (downloadState.downloading) {
    bgLog.debug('Download requested while already in progress', {
      modelId: MODEL_ID,
      progress: downloadState.progress,
    });
    res.json({ ok: true, downloading: true });
    return;
  }

  downloadState.downloading = true;
  downloadState.error = null;
  void runModelDownload();
  res.status(202).json({ ok: true, downloading: true });
});

modelsRouter.post('/remove-background', async (req: Request, res: Response) => {
  const parsed = RemoveBackgroundBodySchema.safeParse(req.body);
  if (!parsed.success) {
    bgLog.warn('Invalid remove-background request body', {
      issues: parsed.error.issues.map((issue) => issue.message),
    });
    res.status(400).json({ error: 'Invalid request body: expected rgbBase64, width, height' });
    return;
  }

  const { rgbBase64, width, height } = parsed.data;
  if (!isModelInstalled()) {
    bgLog.warn('Background removal requested before local model installation', {
      modelId: MODEL_ID,
      width,
      height,
    });
    res.status(400).json({ error: 'Local BiRefNet-general model is not installed yet' });
    return;
  }

  const expectedRgbBytes = width * height * 3;
  const rgbBuffer = Buffer.from(rgbBase64, 'base64');
  if (rgbBuffer.byteLength !== expectedRgbBytes) {
    bgLog.warn('RGB buffer byte length mismatch', {
      width,
      height,
      expectedRgbBytes,
      actualRgbBytes: rgbBuffer.byteLength,
    });
    res.status(400).json({
      error: `RGB buffer size mismatch: expected ${expectedRgbBytes} bytes, received ${rgbBuffer.byteLength}`,
    });
    return;
  }

  const modelPath = path.join(getModelRootDir(), MODEL_FILE);
  const requestStartMs = Date.now();
  bgLog.info('Dispatching native background removal to worker', {
    width,
    height,
    rgbBytes: rgbBuffer.byteLength,
    modelPath,
  });

  try {
    const response = (await runWorkerRequest({
      type: 'infer',
      modelPath,
      width,
      height,
      rgbBase64,
    })) as InferSuccessResponse;

    bgLog.info('Completed native background removal in worker', {
      ...response.meta,
      ...response.timings,
      ipcRoundTripMs: Date.now() - requestStartMs,
      maskWidth: response.width,
      maskHeight: response.height,
    });

    res.json({
      width: response.width,
      height: response.height,
      maskBase64: response.maskBase64,
    });
  } catch (err: unknown) {
    bgLog.error('Native background removal failed', {
      width,
      height,
      rgbBytes: rgbBuffer.byteLength,
      totalMs: Date.now() - requestStartMs,
      ...formatError(err),
    });
    const message = err instanceof Error ? err.message : 'Background removal failed';
    res.status(500).json({ error: message });
  }
});

modelsRouter.delete('/', async (_req: Request, res: Response) => {
  if (downloadState.downloading) {
    bgLog.warn('Blocked model deletion while download is active', { modelId: MODEL_ID });
    res.status(409).json({ error: 'Cannot delete model while download is in progress' });
    return;
  }

  const hadActiveWorker = Boolean(workerProcess);
  if (workerProcess) {
    await runWorkerRequest({ type: 'dispose' }).catch(() => {});
    shutdownBgWorker();
  }

  const modelDir = getModelRootDir();
  fs.rmSync(modelDir, { recursive: true, force: true });
  downloadState.progress = 0;
  downloadState.currentFile = '';
  downloadState.downloadedBytes = 0;
  downloadState.totalBytes = 0;
  downloadState.error = null;

  bgLog.info('Deleted local BiRefNet model files', {
    modelId: MODEL_ID,
    modelDir,
    hadActiveWorker,
  });

  res.json({ ok: true });
});
