import os from 'os';
import * as ort from 'onnxruntime-node';

const IMAGENET_MEAN = [0.485, 0.456, 0.406] as const;
const IMAGENET_STD = [0.229, 0.224, 0.225] as const;

export interface InferRequestMessage {
  type: 'infer';
  id: string;
  modelPath: string;
  width: number;
  height: number;
  rgbBase64: string;
}

export interface DisposeRequestMessage {
  type: 'dispose';
  id: string;
}

export type WorkerRequestMessage = InferRequestMessage | DisposeRequestMessage;

export interface InferSuccessResponse {
  type: 'result';
  id: string;
  width: number;
  height: number;
  maskBase64: string;
  timings: {
    loadMs: number;
    preprocessMs: number;
    inferMs: number;
    postprocessMs: number;
    totalMs: number;
  };
  meta: {
    inputNames: readonly string[];
    outputNames: readonly string[];
    inputDims: readonly number[];
    inputType: string;
    outputDims: readonly number[];
    outputType: string;
    rssMB: number;
    heapUsedMB: number;
  };
}

export interface ErrorResponse {
  type: 'error';
  id: string;
  message: string;
  stack?: string;
  rssMB: number;
  heapUsedMB: number;
}

export interface DisposedResponse {
  type: 'disposed';
  id: string;
}

export type WorkerResponseMessage =
  | InferSuccessResponse
  | ErrorResponse
  | DisposedResponse;

interface CachedSession {
  session: ort.InferenceSession;
  modelPath: string;
}

let cachedSession: CachedSession | null = null;

function getMemoryStats(): { rssMB: number; heapUsedMB: number } {
  const mem = process.memoryUsage();
  return {
    rssMB: Math.round((mem.rss / (1024 * 1024)) * 10) / 10,
    heapUsedMB: Math.round((mem.heapUsed / (1024 * 1024)) * 10) / 10,
  };
}

function float16ToFloat32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exp = (bits & 0x7c00) >> 10;
  const frac = bits & 0x03ff;

  if (exp === 0) {
    return frac === 0 ? sign * 0 : sign * Math.pow(2, -14) * (frac / 1024);
  }
  if (exp === 0x1f) {
    return frac === 0 ? sign * Infinity : NaN;
  }
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

function float32ToFloat16(value: number): number {
  const f32 = new Float32Array(1);
  const u32 = new Uint32Array(f32.buffer);
  f32[0] = value;
  const x = u32[0];

  const sign = (x >> 16) & 0x8000;
  let mantissa = x & 0x007fffff;
  let exp = ((x >> 23) & 0xff) - 127 + 15;

  if (exp <= 0) {
    if (exp < -10) return sign;
    mantissa = (mantissa | 0x00800000) >> (1 - exp);
    return sign | ((mantissa + 0x00001000) >> 13);
  }
  if (exp === 0xff - 127 + 15) {
    if (mantissa === 0) return sign | 0x7c00;
    return sign | 0x7c00 | (mantissa >> 13) | 1;
  }
  if (exp > 30) {
    return sign | 0x7c00;
  }
  return sign | (exp << 10) | ((mantissa + 0x00001000) >> 13);
}

async function loadSession(modelPath: string): Promise<ort.InferenceSession> {
  if (cachedSession && cachedSession.modelPath === modelPath) {
    return cachedSession.session;
  }

  if (cachedSession) {
    await cachedSession.session.release().catch(() => {});
    cachedSession = null;
  }

  const threads = Math.max(1, Math.min(4, os.cpus().length));
  const session = await ort.InferenceSession.create(modelPath, {
    executionProviders: ['cpu'],
    enableCpuMemArena: false,
    enableMemPattern: false,
    intraOpNumThreads: threads,
    interOpNumThreads: 1,
  });

  cachedSession = { session, modelPath };
  return session;
}

function sendResponse(msg: WorkerResponseMessage): void {
  if (typeof process.send === 'function') {
    process.send(msg);
  }
}

async function handleInfer(msg: InferRequestMessage): Promise<void> {
  const totalStartMs = Date.now();
  const rgbBuffer = Buffer.from(msg.rgbBase64, 'base64');
  const expectedBytes = msg.width * msg.height * 3;
  if (rgbBuffer.byteLength !== expectedBytes) {
    throw new Error(
      `RGB buffer size mismatch: expected ${expectedBytes} bytes, received ${rgbBuffer.byteLength}`
    );
  }

  const loadStartMs = Date.now();
  const session = await loadSession(msg.modelPath);
  const loadMs = Date.now() - loadStartMs;

  const preprocessStartMs = Date.now();
  const planeSize = msg.width * msg.height;
  const floatData = new Float32Array(planeSize * 3);
  const inv255 = 1 / 255;

  for (let i = 0; i < planeSize; i++) {
    const p = i * 3;
    floatData[i] = (rgbBuffer[p] * inv255 - IMAGENET_MEAN[0]) / IMAGENET_STD[0];
    floatData[planeSize + i] =
      (rgbBuffer[p + 1] * inv255 - IMAGENET_MEAN[1]) / IMAGENET_STD[1];
    floatData[2 * planeSize + i] =
      (rgbBuffer[p + 2] * inv255 - IMAGENET_MEAN[2]) / IMAGENET_STD[2];
  }

  const inputName = session.inputNames[0] ?? 'input_image';
  const inputMeta = session.inputMetadata.find((m) => m.name === inputName);
  const expectsFloat16 = inputMeta?.isTensor && inputMeta.type === 'float16';

  let inputTensor: ort.Tensor;
  if (expectsFloat16) {
    const fp16Data = new Uint16Array(floatData.length);
    for (let i = 0; i < floatData.length; i++) {
      fp16Data[i] = float32ToFloat16(floatData[i]);
    }
    inputTensor = new ort.Tensor('float16', fp16Data, [1, 3, msg.height, msg.width]);
  } else {
    inputTensor = new ort.Tensor('float32', floatData, [1, 3, msg.height, msg.width]);
  }
  const preprocessMs = Date.now() - preprocessStartMs;

  const inferStartMs = Date.now();
  const outputs = await session.run({ [inputName]: inputTensor });
  const inferMs = Date.now() - inferStartMs;

  const outputName = session.outputNames[0] ?? 'output_image';
  const outputTensor = outputs[outputName] ?? Object.values(outputs)[0];
  if (!outputTensor) {
    throw new Error('ONNX model did not return an output tensor');
  }

  const postprocessStartMs = Date.now();
  const dims = outputTensor.dims;
  if (dims.length < 2) {
    throw new Error(`Unexpected output tensor dimensions: [${dims.join(', ')}]`);
  }
  const maskH = Number(dims[dims.length - 2]);
  const maskW = Number(dims[dims.length - 1]);
  const maskSize = maskW * maskH;
  const maskBytes = new Uint8Array(maskSize);

  const rawData = outputTensor.data;
  if (rawData instanceof Float32Array) {
    for (let i = 0; i < maskSize; i++) {
      maskBytes[i] = Math.round((1 / (1 + Math.exp(-rawData[i]))) * 255);
    }
  } else if (rawData instanceof Uint16Array) {
    for (let i = 0; i < maskSize; i++) {
      const logit = float16ToFloat32(rawData[i]);
      maskBytes[i] = Math.round((1 / (1 + Math.exp(-logit))) * 255);
    }
  } else {
    throw new Error(`Unsupported output tensor type: ${outputTensor.type}`);
  }

  const maskBase64 = Buffer.from(maskBytes).toString('base64');
  const postprocessMs = Date.now() - postprocessStartMs;

  sendResponse({
    type: 'result',
    id: msg.id,
    width: maskW,
    height: maskH,
    maskBase64,
    timings: {
      loadMs,
      preprocessMs,
      inferMs,
      postprocessMs,
      totalMs: Date.now() - totalStartMs,
    },
    meta: {
      inputNames: session.inputNames,
      outputNames: session.outputNames,
      inputDims: inputTensor.dims,
      inputType: inputTensor.type,
      outputDims: outputTensor.dims,
      outputType: outputTensor.type,
      ...getMemoryStats(),
    },
  });
}

let queue: Promise<void> = Promise.resolve();

process.on('message', (raw: unknown) => {
  const msg = raw as WorkerRequestMessage;
  if (!msg || typeof msg !== 'object' || !('type' in msg)) {
    return;
  }

  queue = queue.then(async () => {
    try {
      if (msg.type === 'infer') {
        await handleInfer(msg);
      } else if (msg.type === 'dispose') {
        if (cachedSession) {
          await cachedSession.session.release().catch(() => {});
          cachedSession = null;
        }
        sendResponse({ type: 'disposed', id: msg.id });
      }
    } catch (err: unknown) {
      sendResponse({
        type: 'error',
        id: msg.id,
        message: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        ...getMemoryStats(),
      });
    }
  });
});

process.on('disconnect', () => {
  process.exit(0);
});
