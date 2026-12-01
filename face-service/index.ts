// Face detection microservice (scale mode). Stateless: bytes in, boxes out.
// Scales on its own because it is the most CPU-heavy step; could move to GPU without touching the rest.
import express from 'express';
import { detectFaces } from './detect.js';

const app = express();
app.get('/health', (_req, res) => {
  res.json({ ok: true });
});
app.post('/detect', express.raw({ type: ['image/jpeg', 'image/png'], limit: '20mb' }), async (req, res) => {
  const body: unknown = req.body;
  if (!Buffer.isBuffer(body) || body.length === 0) {
    res.status(400).json({ error: 'Send JPEG or PNG bytes' });
    return;
  }
  try {
    res.json(await detectFaces(body));
  } catch (err) {
    console.error('detect failed', err);
    res.status(422).json({ error: 'Could not read image' });
  }
});

const port = Number(process.env.FACE_PORT || 4100);
app.listen(port, () => console.log(`face-service on :${port}`));
