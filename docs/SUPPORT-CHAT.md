# Website support chat

`POST /api/support/chat` powers the 24/7 support assistant on mykasapp.com.

## Contract

Request:

```json
{
  "message": "How do I send KAS to a name?",
  "history": [{ "role": "user", "content": "Hello" }]
}
```

Response:

```json
{ "reply": "...", "escalate": false, "source": "ai" }
```

`source` is `ai`, `faq`, or `fallback`. When `escalate` is true the website
offers a WhatsApp handover to the Kasapp team with the chat summary, plus
admin@mykasapp.com as an alternative.

## Safety shape

- Answers come from the fixed knowledge base in `src/services/support.service.ts`
  and nowhere else. The model runs server side with the existing `GROQ_API_KEY`;
  no key ever reaches the browser.
- Deterministic escalation triggers (refund, failed, charged, complaint,
  human, agent, admin, fraud, stolen, locked, and similar) go straight to a
  human without calling the model.
- If the model is missing or down, a deterministic FAQ matcher answers, and
  anything unmatched escalates instead of guessing.
- Read only: no account, balance, or payment access. No admin key needed.
- Rate limited per IP (default 20 messages per 10 minutes), message capped at
  1000 characters, history capped at 6 turns.
- CORS restricted to mykasapp.com and www.mykasapp.com, plus localhost for
  development. Add origins with `SUPPORT_CORS_ORIGINS` (comma separated).

## Environment

| Name | Required | Notes |
| --- | --- | --- |
| `GROQ_API_KEY` | For AI answers | Already used by the WhatsApp intent parser. Without it the FAQ fallback answers. |
| `GROQ_MODEL` | No | Defaults to the same model as the intent parser. |
| `SUPPORT_CORS_ORIGINS` | No | Extra allowed origins, comma separated. |
| `SUPPORT_RATE_LIMIT` | No | Messages per IP per 10 minutes. Default 20. |

## Updating answers

Edit `SUPPORT_FAQS` in `src/services/support.service.ts`, keep every claim
true today (pilot in preparation, bills not live, Quidax onboarding in
progress), and mirror the change in the website FAQ in kasapp-frontend.
