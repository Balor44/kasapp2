import OpenAI from 'openai';

/**
 * Website support assistant.
 *
 * Answers come from the fixed knowledge base below and nowhere else. The AI
 * model only rephrases and selects from that base under a strict prompt. If
 * the model is unavailable, the deterministic FAQ matcher answers instead,
 * and anything outside the base escalates to a human. Nothing here can move
 * money, read accounts, or see user data.
 */

export interface SupportFaq {
  id: string;
  question: string;
  answer: string;
  keywords: string[];
}

export const SUPPORT_FAQS: SupportFaq[] = [
  {
    id: 'what-is-kasapp',
    question: 'What is Kasapp?',
    answer:
      'Kasapp is a wallet that lives inside WhatsApp and Telegram. You can send KAS to a name, a phone number, or a Kaspa address, and use everyday services like airtime, data and bills, all from chat. The pilot is in preparation and the waitlist is open at mykasapp.com.',
    keywords: ['what is kasapp', 'about kasapp', 'what does kasapp do', 'kasapp'],
  },
  {
    id: 'send-kas',
    question: 'How do I send KAS?',
    answer:
      'Inside Kasapp on WhatsApp or Telegram you can send KAS to a .k name, a .kas name, a phone number, or a Kaspa address. Kasapp shows you the resolved address and asks for your PIN before anything is sent.',
    keywords: ['send kas', 'send money', 'transfer', 'pay someone', 'send to'],
  },
  {
    id: 'names',
    question: 'What are kasapp.k and mykasapp.kas?',
    answer:
      'They are names Kasapp registered for itself. kasapp.k was registered through dotk and mykasapp.kas through KNS, and both resolve inside Kasapp, so people can pay a name instead of a long address.',
    keywords: ['kasapp.k', 'mykasapp.kas', 'dotk', 'kns', 'domain', 'name'],
  },
  {
    id: 'pilot-waitlist',
    question: 'Is Kasapp live? How do I join?',
    answer:
      'Kasapp is built and preparing for its pilot. The waitlist is open at mykasapp.com, and joining it is the best way to be invited when pilot places open.',
    keywords: ['live', 'join', 'waitlist', 'pilot', 'sign up', 'signup', 'register', 'available'],
  },
  {
    id: 'bills',
    question: 'How do bills work?',
    answer:
      'The Kasapp Bills service covers airtime, data, electricity and cable TV paid in naira. It is in pilot preparation, so live vending has not started yet. The full explanation, including how payment links, receipts and refunds work, is at mykasapp.com/bills.',
    keywords: ['bill', 'airtime', 'data', 'electricity', 'cable', 'dstv', 'gotv', 'token', 'meter'],
  },
  {
    id: 'payment-links',
    question: 'How do I pay for a bill?',
    answer:
      'You choose the service in chat, confirm the details, then pay through a secure payment link to a hosted checkout page. Kasapp never asks you to type full account numbers or card details into WhatsApp chat.',
    keywords: ['pay for', 'payment link', 'checkout', 'card details', 'account number'],
  },
  {
    id: 'receipts-refunds',
    question: 'What about receipts and refunds?',
    answer:
      'Every order gets a receipt with a reference. If vending fails after payment, the order is retried and, where it still cannot be delivered, refunded to the source. Keep your receipt reference when you contact support. The policy in full is at mykasapp.com/bills.',
    keywords: ['receipt', 'refund policy', 'reference'],
  },
  {
    id: 'pin-safety',
    question: 'How is my money kept safe?',
    answer:
      'Money only leaves your Kasapp wallet after you confirm the details and enter your PIN. Never share your PIN or your recovery phrase with anyone. Kasapp support will never ask for either.',
    keywords: ['safe', 'safety', 'pin', 'secure', 'security', 'recovery phrase', 'seed'],
  },
  {
    id: 'merchant',
    question: 'Can I use Kasapp as a merchant?',
    answer:
      'Yes. Kasapp has a merchant mode you can switch to from settings in chat, so you can receive payments and see your sales. Switching back to a personal account is just as easy.',
    keywords: ['merchant', 'business', 'sell', 'shop', 'receive payment'],
  },
  {
    id: 'stablecoin-swaps',
    question: 'Can I swap USDT or USDC to naira?',
    answer:
      'Kasapp is onboarding as a merchant with Quidax, the SEC registered Nigerian exchange, to power USDT and USDC to naira swaps inside Kasapp. That rail is not live yet, so swaps are not available today.',
    keywords: ['usdt', 'usdc', 'swap', 'quidax', 'stablecoin', 'convert', 'cash out', 'naira'],
  },
  {
    id: 'fees',
    question: 'What are the fees?',
    answer:
      'Fees are always shown to you in chat before you confirm, and nothing is charged until you approve. I cannot quote a fee list here because it depends on the service, so check the confirmation screen, or ask a human if you need a specific figure.',
    keywords: ['fee', 'fees', 'charge', 'cost', 'price', 'how much'],
  },
  {
    id: 'channels',
    question: 'Where can I use Kasapp?',
    answer:
      'Kasapp works inside WhatsApp and Telegram, with the same wallet on both. Start from mykasapp.com, or find the Telegram bot at t.me/MyKasappBot.',
    keywords: ['whatsapp', 'telegram', 'app', 'download', 'android', 'iphone', 'ios'],
  },
  {
    id: 'contact',
    question: 'How do I reach a human?',
    answer:
      'You can ask me to connect you and I will hand over to the Kasapp team on WhatsApp, or email admin@mykasapp.com. Include your receipt reference if your question is about an order.',
    keywords: ['contact', 'email', 'support', 'help', 'talk to'],
  },
];

export const SUPPORT_KNOWLEDGE_BASE = SUPPORT_FAQS.map(
  (f) => `Q: ${f.question}\nA: ${f.answer}`
).join('\n\n');

/** Words that always go to a human, whatever the model would say. */
export const ESCALATION_TRIGGERS = [
  'refund',
  'failed',
  'charged',
  'complaint',
  'complain',
  'human',
  'agent',
  'admin',
  'fraud',
  'stolen',
  'locked',
  'scam',
  'missing money',
  'debited',
  'not received',
  'wrong amount',
  'speak to someone',
  'real person',
];

export function needsEscalation(message: string): boolean {
  const text = ` ${message.toLowerCase()} `;
  return ESCALATION_TRIGGERS.some((t) => text.includes(t));
}

/** Deterministic FAQ match used when the AI model is unavailable. */
export function matchFaq(message: string): SupportFaq | null {
  const text = message.toLowerCase();
  let best: SupportFaq | null = null;
  let bestScore = 0;
  for (const faq of SUPPORT_FAQS) {
    let score = 0;
    for (const kw of faq.keywords) {
      if (text.includes(kw)) score += kw.includes(' ') ? 3 : 1;
    }
    if (score > bestScore) {
      bestScore = score;
      best = faq;
    }
  }
  return bestScore > 0 ? best : null;
}

export interface SupportTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface SupportAnswer {
  reply: string;
  escalate: boolean;
  source: 'ai' | 'faq' | 'fallback';
}

export type SupportAiChat = (
  systemPrompt: string,
  turns: SupportTurn[]
) => Promise<string>;

export const SUPPORT_SYSTEM_PROMPT = `You are the Kasapp website support assistant. You answer visitors using ONLY the knowledge base below.

RULES:
- Use only facts from the knowledge base. Never invent fees, prices, dates, partnerships, features, user numbers, or availability.
- Kasapp is preparing for pilot with a waitlist open. Never invite visitors to use it live today.
- Bills vending is in pilot preparation, not live. Quidax onboarding is in progress, not a partnership, and swaps are not live. There is no P2P engine.
- If the question is not covered by the knowledge base, say you do not have that information and offer to connect the visitor with the Kasapp team. Do not guess.
- Never ask for a PIN, recovery phrase, password, card details, or account numbers.
- Keep replies short, warm, and in plain English. Two or three sentences is plenty.
- End with a helpful next step where one exists, such as the waitlist, the bills page, or speaking with the team.

KNOWLEDGE BASE:
${SUPPORT_KNOWLEDGE_BASE}`;

const ESCALATION_REPLY =
  'That sounds like something the Kasapp team should look at directly. I can hand you over on WhatsApp with a summary of our chat, or you can email admin@mykasapp.com. If it is about an order, please include your receipt reference.';

const FALLBACK_REPLY =
  'I do not have a certain answer for that, and I would rather not guess. I can connect you with the Kasapp team on WhatsApp, or you can email admin@mykasapp.com. You can also ask me about sending KAS, bills, the pilot waitlist, or merchant mode.';

async function defaultAiChat(systemPrompt: string, turns: SupportTurn[]): Promise<string> {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) throw new Error('GROQ_API_KEY is not set');
  const client = new OpenAI({ apiKey, baseURL: 'https://api.groq.com/openai/v1' });
  const completion = await client.chat.completions.create({
    model: process.env.GROQ_MODEL || 'openai/gpt-oss-20b',
    messages: [
      { role: 'system', content: systemPrompt },
      ...turns.map((t) => ({ role: t.role, content: t.content })),
    ],
    temperature: 0.2,
    max_tokens: 300,
  });
  const text = completion.choices?.[0]?.message?.content?.trim();
  if (!text) throw new Error('Empty AI reply');
  return text;
}

export interface SupportDeps {
  aiChat?: SupportAiChat;
}

export async function answerSupport(
  message: string,
  history: SupportTurn[] = [],
  deps: SupportDeps = {}
): Promise<SupportAnswer> {
  if (needsEscalation(message)) {
    return { reply: ESCALATION_REPLY, escalate: true, source: 'fallback' };
  }

  const turns: SupportTurn[] = [
    ...history.slice(-6),
    { role: 'user', content: message },
  ];

  try {
    const reply = await (deps.aiChat ?? defaultAiChat)(SUPPORT_SYSTEM_PROMPT, turns);
    return { reply, escalate: false, source: 'ai' };
  } catch {
    const faq = matchFaq(message);
    if (faq) return { reply: faq.answer, escalate: false, source: 'faq' };
    return { reply: FALLBACK_REPLY, escalate: true, source: 'fallback' };
  }
}

/** Simple in memory rate limiter, keyed by caller supplied id such as IP. */
export class RateLimiter {
  private hits = new Map<string, number[]>();

  constructor(
    private limit = 20,
    private windowMs = 10 * 60 * 1000
  ) {}

  allow(key: string, now = Date.now()): boolean {
    const recent = (this.hits.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(now);
    this.hits.set(key, recent);
    return true;
  }
}
