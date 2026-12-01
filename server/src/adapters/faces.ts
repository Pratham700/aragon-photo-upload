// Face-detector strategy. One interface (see types.ts), two implementations, picked by APP_MODE.
import { config, MODE } from '../config.js';
import type { Detection, FaceDetector } from '../types.js';

class RemoteFaceDetector implements FaceDetector {
  constructor(private readonly baseUrl: string) {}

  async detect(jpeg: Buffer): Promise<Detection> {
    const res = await fetch(`${this.baseUrl}/detect`, {
      method: 'POST',
      headers: { 'Content-Type': 'image/jpeg' },
      body: new Uint8Array(jpeg),
      signal: AbortSignal.timeout(20_000), // never hang a worker on a slow dependency
    });
    if (!res.ok) throw new Error(`face-service responded ${res.status}`);
    return (await res.json()) as Detection;
  }
}

class LocalFaceDetector implements FaceDetector {
  async detect(jpeg: Buffer): Promise<Detection> {
    // Same code the microservice runs, loaded in-process for the demo.
    const { detectFaces } = await import('../../../face-service/detect.js');
    return detectFaces(jpeg);
  }
}

export function createFaceDetector(): FaceDetector {
  return MODE === 'scale' ? new RemoteFaceDetector(config.faceServiceUrl) : new LocalFaceDetector();
}
