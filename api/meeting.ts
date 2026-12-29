import { timingSafeEqual } from 'node:crypto';
import { GoogleGenAI } from '@google/genai';
import { analyzeMeetingOnServer } from '../server/meetingAnalysis';

export default async function handler(req: any, res: any) {
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });
  const secret = process.env.TEAMPAD_ACCESS_TOKEN;
  const key = process.env.GEMINI_API_KEY;
  if (!secret || secret.length < 32 || !key) return res.status(503).json({ error: 'Server not configured' });
  const supplied = Buffer.from(String(req.headers.authorization || ''));
  const expected = Buffer.from('Bearer ' + secret);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return res.status(401).json({ error: 'Unauthorized' });
  try {
    const body = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    if (body?.action === 'analyze') {
      if (typeof body.transcript !== 'string' || !body.transcript.trim() || body.transcript.length > 200000) return res.status(400).json({ error: 'Invalid transcript' });
      return res.status(200).json(await analyzeMeetingOnServer(body.transcript));
    }
    if (body?.action === 'live-token') {
      const ai = new GoogleGenAI({ apiKey: key, httpOptions: { apiVersion: 'v1alpha' } });
      const token = await ai.authTokens.create({ config: { uses: 1, expireTime: new Date(Date.now() + 30 * 60 * 1000).toISOString(), newSessionExpireTime: new Date(Date.now() + 60 * 1000).toISOString(), liveConnectConstraints: { model: 'gemini-2.5-flash-native-audio-preview-12-2025', config: { responseModalities: ['AUDIO' as any], inputAudioTranscription: {} } } } });
      return res.status(200).json({ token: token.name });
    }
    return res.status(400).json({ error: 'Unknown action' });
  } catch {
    return res.status(502).json({ error: 'Gemini request failed' });
  }
}
