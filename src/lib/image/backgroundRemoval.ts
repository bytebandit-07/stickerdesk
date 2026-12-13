import { logger } from '../../utils/logger';

const LOG_COMPONENT = 'BackgroundRemoval';
const MODEL_INPUT_SIZE = 1024;

export const BIREFNET_MODEL_ID = 'onnx-community/BiRefNet-ONNX';

export interface ModelStatus {
  modelId: string;
  dtype: 'fp16' | 'fp32' | 'q8';
  installed: boolean;
  modelsDir: string;
  downloading: boolean;
  progress: number;
  currentFile: string;
  downloadedBytes: number;
  totalBytes: number;
  error: string | null;
}

export type BgRemovalProgressCallback = (pct: number, text: string) => void;

interface RemoveBackgroundResponse {
  width: number;
  height: number;
  maskBase64: string;
}

function formatMB(bytes: number): string {
  return (bytes / (1024 * 1024)).toFixed(1);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function encodeBytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    parts.push(String.fromCharCode(...chunk));
  }
  return btoa(parts.join(''));
}

function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function resizeImageDataToRgbBytes(
  source: ImageData,
  targetW: number,
  targetH: number
): Uint8Array {
  const srcCanvas = document.createElement('canvas');
  srcCanvas.width = source.width;
  srcCanvas.height = source.height;
  const srcCtx = srcCanvas.getContext('2d');
  if (!srcCtx) {
    throw new Error('Failed to create 2D context for source canvas');
  }

  // Keep original RGB intact during resampling by ignoring alpha on the temporary copy
  const opaqueCopy = new ImageData(
    new Uint8ClampedArray(source.data),
    source.width,
    source.height
  );
  for (let i = 3; i < opaqueCopy.data.length; i += 4) {
    opaqueCopy.data[i] = 255;
  }
  srcCtx.putImageData(opaqueCopy, 0, 0);

  const dstCanvas = document.createElement('canvas');
  dstCanvas.width = targetW;
  dstCanvas.height = targetH;
  const dstCtx = dstCanvas.getContext('2d');
  if (!dstCtx) {
    throw new Error('Failed to create 2D context for resize canvas');
  }
  dstCtx.imageSmoothingEnabled = true;
  dstCtx.imageSmoothingQuality = 'high';
  dstCtx.drawImage(srcCanvas, 0, 0, targetW, targetH);

  const resizedRgba = dstCtx.getImageData(0, 0, targetW, targetH).data;
  const pixelCount = targetW * targetH;
  const rgbBytes = new Uint8Array(pixelCount * 3);
  for (let i = 0; i < pixelCount; i++) {
    const srcIdx = i * 4;
    const dstIdx = i * 3;
    rgbBytes[dstIdx] = resizedRgba[srcIdx];
    rgbBytes[dstIdx + 1] = resizedRgba[srcIdx + 1];
    rgbBytes[dstIdx + 2] = resizedRgba[srcIdx + 2];
  }
  return rgbBytes;
}

function resizeMaskToDimensions(
  maskBytes: Uint8Array,
  maskW: number,
  maskH: number,
  targetW: number,
  targetH: number
): Uint8ClampedArray {
  const maskCanvas = document.createElement('canvas');
  maskCanvas.width = maskW;
  maskCanvas.height = maskH;
  const maskCtx = maskCanvas.getContext('2d');
  if (!maskCtx) {
    throw new Error('Failed to create 2D context for mask canvas');
  }

  const maskRgba = new Uint8ClampedArray(maskW * maskH * 4);
  for (let i = 0; i < maskW * maskH; i++) {
    const p = i * 4;
    maskRgba[p] = 255;
    maskRgba[p + 1] = 255;
    maskRgba[p + 2] = 255;
    maskRgba[p + 3] = maskBytes[i];
  }
  maskCtx.putImageData(new ImageData(maskRgba, maskW, maskH), 0, 0);

  const outCanvas = document.createElement('canvas');
  outCanvas.width = targetW;
  outCanvas.height = targetH;
  const outCtx = outCanvas.getContext('2d');
  if (!outCtx) {
    throw new Error('Failed to create 2D context for mask upsample canvas');
  }
  outCtx.imageSmoothingEnabled = true;
  outCtx.imageSmoothingQuality = 'high';
  outCtx.drawImage(maskCanvas, 0, 0, targetW, targetH);

  return outCtx.getImageData(0, 0, targetW, targetH).data;
}

export async function getLocalModelStatus(baseUrl: string): Promise<ModelStatus> {
  const res = await fetch(`${baseUrl}/ai/models/status`);
  if (!res.ok) {
    throw new Error(`Failed to check model status (HTTP ${res.status})`);
  }
  return (await res.json()) as ModelStatus;
}

export async function ensureLocalModelDownloaded(
  baseUrl: string,
  token: string,
  onProgress?: BgRemovalProgressCallback
): Promise<ModelStatus> {
  let status = await getLocalModelStatus(baseUrl);
  if (status.installed) {
    logger.debug(LOG_COMPONENT, 'Local BiRefNet model is already installed', {
      modelId: status.modelId,
      dtype: status.dtype,
    });
    return status;
  }

  logger.info(LOG_COMPONENT, 'Ensuring local BiRefNet model is downloaded', {
    modelId: status.modelId,
    alreadyDownloading: status.downloading,
  });

  onProgress?.(Math.max(2, status.progress), 'Starting one-time BiRefNet-general download...');

  if (!status.downloading) {
    const startRes = await fetch(`${baseUrl}/ai/models/download`, {
      method: 'POST',
      headers: {
        'x-stickerdesk-token': token,
      },
    });
    if (!startRes.ok) {
      const errBody = (await startRes.json().catch(() => ({}))) as { error?: string };
      const message =
        errBody.error ?? `Failed to start model download (HTTP ${startRes.status})`;
      logger.error(LOG_COMPONENT, 'Failed to trigger local model download', {
        status: startRes.status,
        message,
      });
      throw new Error(message);
    }
  }

  while (true) {
    await sleep(400);
    status = await getLocalModelStatus(baseUrl);

    if (status.error) {
      logger.error(LOG_COMPONENT, 'Local model download reported error', {
        error: status.error,
        currentFile: status.currentFile,
      });
      throw new Error(status.error);
    }

    if (status.installed) {
      logger.info(LOG_COMPONENT, 'Local BiRefNet model ready', {
        modelId: status.modelId,
        downloadedBytes: status.downloadedBytes,
      });
      onProgress?.(100, 'BiRefNet-general downloaded locally');
      return status;
    }

    if (!status.downloading) {
      const msg = 'Model download stopped before all files finished';
      logger.error(LOG_COMPONENT, msg, {
        currentFile: status.currentFile,
        downloadedBytes: status.downloadedBytes,
      });
      throw new Error(msg);
    }

    const sizeDetail =
      status.totalBytes > 0
        ? `${formatMB(status.downloadedBytes)} / ${formatMB(status.totalBytes)} MB`
        : `${formatMB(status.downloadedBytes)} MB`;
    const fileLabel = status.currentFile ? ` (${status.currentFile})` : '';
    onProgress?.(
      Math.max(2, status.progress),
      `Downloading BiRefNet locally${fileLabel}: ${sizeDetail}`
    );
  }
}

export async function removeBackgroundBiRefNet(
  source: ImageData,
  serverConfig: { baseUrl: string; token: string },
  onProgress?: BgRemovalProgressCallback
): Promise<ImageData> {
  const totalStartMs = performance.now();
  logger.info(LOG_COMPONENT, 'Starting background removal', {
    width: source.width,
    height: source.height,
  });

  try {
    await ensureLocalModelDownloaded(serverConfig.baseUrl, serverConfig.token, onProgress);

    onProgress?.(35, 'Preparing 1024×1024 input...');
    const rgbBytes = resizeImageDataToRgbBytes(source, MODEL_INPUT_SIZE, MODEL_INPUT_SIZE);
    const rgbBase64 = encodeBytesToBase64(rgbBytes);

    onProgress?.(55, 'Running local BiRefNet-general (native 64-bit CPU)...');
    const requestStartMs = performance.now();
    const res = await fetch(`${serverConfig.baseUrl}/ai/models/remove-background`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-stickerdesk-token': serverConfig.token,
      },
      body: JSON.stringify({
        rgbBase64,
        width: MODEL_INPUT_SIZE,
        height: MODEL_INPUT_SIZE,
      }),
    });

    if (!res.ok) {
      const errBody = (await res.json().catch(() => ({}))) as { error?: string };
      const message = errBody.error ?? `Background removal failed (HTTP ${res.status})`;
      logger.error(LOG_COMPONENT, 'Background removal server request failed', {
        httpStatus: res.status,
        width: source.width,
        height: source.height,
        message,
      });
      throw new Error(message);
    }

    const payload = (await res.json()) as RemoveBackgroundResponse;
    const requestMs = Math.round(performance.now() - requestStartMs);
    const maskData = decodeBase64Bytes(payload.maskBase64);
    const expectedMaskBytes = payload.width * payload.height;

    if (maskData.length !== expectedMaskBytes) {
      const msg = `Mask size mismatch: expected ${expectedMaskBytes} bytes, received ${maskData.length}`;
      logger.error(LOG_COMPONENT, msg, {
        width: source.width,
        height: source.height,
        maskWidth: payload.width,
        maskHeight: payload.height,
      });
      throw new Error(msg);
    }

    onProgress?.(92, 'Refining full-resolution alpha mask...');
    const resizedMaskRgba = resizeMaskToDimensions(
      maskData,
      payload.width,
      payload.height,
      source.width,
      source.height
    );

    const result = new ImageData(
      new Uint8ClampedArray(source.data),
      source.width,
      source.height
    );
    const dst = result.data;
    const pixelCount = source.width * source.height;

    for (let i = 0; i < pixelCount; i++) {
      const alphaIdx = i * 4 + 3;
      const srcAlpha = dst[alphaIdx];
      if (srcAlpha === 0) continue;
      dst[alphaIdx] = Math.round((srcAlpha * resizedMaskRgba[alphaIdx]) / 255);
    }

    const totalMs = Math.round(performance.now() - totalStartMs);
    logger.info(LOG_COMPONENT, 'Background removal completed', {
      width: source.width,
      height: source.height,
      maskWidth: payload.width,
      maskHeight: payload.height,
      requestMs,
      totalMs,
      maskBytes: maskData.length,
    });

    onProgress?.(100, 'Done');
    return result;
  } catch (err: unknown) {
    logger.error(LOG_COMPONENT, 'Background removal failed', {
      width: source.width,
      height: source.height,
      totalMs: Math.round(performance.now() - totalStartMs),
      message: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }
}
