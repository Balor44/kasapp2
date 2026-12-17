import { Router, Request, Response, NextFunction } from 'express';
import cors from 'cors';
import { answerSupport, RateLimiter, SupportTurn } from '../services/support.service';

/**
 * Public website support chat. Read only by design: it answers from a fixed
 * knowledge base and can escalate to a human. It never touches accounts,
 * balances, or payments, so it needs no admin key. It is rate limited and
 * length capped, and CORS is restricted to the Kasapp website.
 */

const DEFAULT_ORIGINS = [
  'https://mykasapp.com',
  'https://www.mykasapp.com',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
];

function supportOrigins(): string[] {
  const extra = (process.env.SUPPORT_CORS_ORIGINS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return [...DEFAULT_ORIGINS, ...extra];
}

const limiter = new RateLimiter(
  Number(process.env.SUPPORT_RATE_LIMIT) || 20,
  10 * 60 * 1000
);

const MAX_MESSAGE_CHARS = 1000;
const MAX_HISTORY_TURNS = 6;
const MAX_TURN_CHARS = 1000;

function cleanHistory(raw: unknown): SupportTurn[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter(
      (t): t is SupportTurn =>
        !!t &&
        typeof t === 'object' &&
        ((t as SupportTurn).role === 'user' || (t as SupportTurn).role === 'assistant') &&
        typeof (t as SupportTurn).content === 'string'
    )
    .slice(-MAX_HISTORY_TURNS)
    .map((t) => ({ role: t.role, content: t.content.slice(0, MAX_TURN_CHARS) }));
}

const router = Router();

router.use(
  cors({
    origin: (origin, callback) => {
      // Non browser callers send no Origin. Browsers must be on the allow list.
      if (!origin || supportOrigins().includes(origin)) return callback(null, true);
      return callback(new Error('Origin not allowed'));
    },
  })
);

router.post('/chat', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const key = req.ip ?? 'unknown';
    if (!limiter.allow(key)) {
      return res.status(429).json({
        error: 'Too many messages. Please wait a little, or email admin@mykasapp.com.',
        escalate: true,
      });
    }

    const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
    if (!message) {
      return res.status(400).json({ error: 'A message is required.' });
    }
    if (message.length > MAX_MESSAGE_CHARS) {
      return res.status(400).json({
        error: `Please keep your message under ${MAX_MESSAGE_CHARS} characters.`,
      });
    }

    const answer = await answerSupport(message, cleanHistory(req.body?.history));
    return res.json(answer);
  } catch (err) {
    return next(err);
  }
});

export default router;
