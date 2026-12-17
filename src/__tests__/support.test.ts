import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  answerSupport,
  matchFaq,
  needsEscalation,
  RateLimiter,
  SUPPORT_SYSTEM_PROMPT,
} from '../services/support.service';

test('escalation triggers always go to a human', async () => {
  for (const msg of [
    'I was charged twice, I want a refund',
    'my payment failed',
    'let me talk to a human',
    'my account is locked',
    'I think this is fraud',
  ]) {
    assert.equal(needsEscalation(msg), true, msg);
    const a = await answerSupport(msg, [], {
      aiChat: async () => 'should never be called',
    });
    assert.equal(a.escalate, true, msg);
    assert.match(a.reply, /WhatsApp|admin@mykasapp\.com/);
  }
});

test('normal questions do not escalate', () => {
  assert.equal(needsEscalation('How do I send KAS to a name?'), false);
  assert.equal(needsEscalation('What is Kasapp?'), false);
});

test('AI reply is used when the model answers', async () => {
  let seenPrompt = '';
  const a = await answerSupport('How do I join?', [], {
    aiChat: async (prompt, turns) => {
      seenPrompt = prompt;
      assert.equal(turns[turns.length - 1].content, 'How do I join?');
      return 'Join the waitlist at mykasapp.com.';
    },
  });
  assert.equal(a.source, 'ai');
  assert.equal(a.escalate, false);
  assert.match(a.reply, /waitlist/);
  assert.match(seenPrompt, /ONLY the knowledge base/);
  assert.match(seenPrompt, /not a partnership/);
});

test('AI failure falls back to FAQ matching', async () => {
  const a = await answerSupport('How do I send KAS to a phone number?', [], {
    aiChat: async () => {
      throw new Error('model down');
    },
  });
  assert.equal(a.source, 'faq');
  assert.equal(a.escalate, false);
  assert.match(a.reply, /PIN/);
});

test('AI failure with no FAQ match escalates instead of guessing', async () => {
  const a = await answerSupport('What is the weather in Enugu tomorrow?', [], {
    aiChat: async () => {
      throw new Error('model down');
    },
  });
  assert.equal(a.source, 'fallback');
  assert.equal(a.escalate, true);
});

test('FAQ matcher picks the bills answer for bill questions', () => {
  const faq = matchFaq('Can I pay my electricity bill here?');
  assert.equal(faq?.id, 'bills');
  assert.match(faq!.answer, /pilot preparation/);
});

test('knowledge base makes no partnership or live claims', () => {
  assert.doesNotMatch(SUPPORT_SYSTEM_PROMPT, /Quidax is our partner/i);
  assert.match(SUPPORT_SYSTEM_PROMPT, /onboarding as a merchant with Quidax/);
  assert.match(SUPPORT_SYSTEM_PROMPT, /no P2P engine/i);
});

test('rate limiter caps bursts per key', () => {
  const limiter = new RateLimiter(3, 60_000);
  const now = 1_000_000;
  assert.equal(limiter.allow('1.2.3.4', now), true);
  assert.equal(limiter.allow('1.2.3.4', now + 1), true);
  assert.equal(limiter.allow('1.2.3.4', now + 2), true);
  assert.equal(limiter.allow('1.2.3.4', now + 3), false);
  assert.equal(limiter.allow('5.6.7.8', now + 3), true);
  assert.equal(limiter.allow('1.2.3.4', now + 61_000), true);
});
