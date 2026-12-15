// src/controllers/payment.controller.ts
import { Request, Response } from 'express';
import crypto from 'crypto';
import { RechargeCardModel, IRechargeCard } from '../models/RechargeCard';
import { PaymentIntentModel } from '../models/PaymentIntent';
import { UserModel } from '../models/User';
import { nairaToKAS } from '../utils/price';
import { verifyPaystackSignature } from '../utils/webhookSignature';
import { hashVoucherCode, newTxRef } from '../utils/security';
import { getPaymentProvider, ProviderNotConfiguredError } from '../services/paymentProviders';
import {
  newRevealToken, hashRevealToken, encryptVoucherCode, decryptVoucherCode,
  decideReveal, REVEAL_TOKEN_TTL_MS,
} from '../services/voucherDelivery';
import { sendTelegramMessage, telegramConfigured } from '../services/telegram.service';

const BOT_PHONE = process.env.WHATSAPP_BOT_NUMBER || '2348000000000';

function generateVoucherCode(): string {
  const raw = crypto.randomBytes(8).toString('hex').toUpperCase();
  return `KASP-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}`;
}

export function buildWhatsAppRedeemUrl(voucherCode: string): string {
  return `https://wa.me/${BOT_PHONE}?text=${encodeURIComponent(`redeem ${voucherCode}`)}`;
}

function phoneVariants(phone: string): string[] {
  const digits = String(phone).replace(/[^\d]/g, '');
  return [...new Set([phone, digits, `+${digits}`])];
}

/**
 * Deliver the plaintext code on Telegram when the buyer has linked it.
 * Returns true only when Telegram accepted the message. Never logs the code.
 */
async function deliverViaTelegram(phone: string, voucherCode: string, kasAmount: number): Promise<boolean> {
  if (!telegramConfigured()) return false;
  try {
    const user: any = await UserModel.findOne({ phone: { $in: phoneVariants(phone) } });
    if (!user?.telegramId) return false;
    await sendTelegramMessage(
      Number(user.telegramId),
      `🎟️ Your Kasapp voucher (${kasAmount} KAS) is ready.\n\nCode: ${voucherCode}\n\nRedeem it here with:\n/redeem ${voucherCode}\n\nKeep this code private — anyone holding it can redeem it.`
    );
    return true;
  } catch (error: any) {
    console.error('[Voucher Delivery] Telegram delivery failed:', error?.message);
    return false;
  }
}

/**
 * Shared fulfilment for every provider: create the funded voucher exactly
 * once (unique transactionRef), bind the encrypted code to the payment
 * intent for one-time web reveal, and prefer Telegram delivery when linked.
 */
async function fulfilVoucherPurchase(reference: string, amountNaira: number, userPhone: string): Promise<void> {
  const existing = await RechargeCardModel.findOne({ transactionRef: reference });
  if (existing) return;

  const kasAmount = await nairaToKAS(amountNaira);
  const voucherCode = generateVoucherCode();
  try {
    await RechargeCardModel.create({
      code: hashVoucherCode(voucherCode),
      funded: true,
      amount: kasAmount,
      amountNaira,
      transactionRef: reference,
      purchasedByPhone: userPhone,
      used: false,
      createdAt: new Date(),
    });
  } catch (createError: any) {
    if (createError?.code === 11000 && createError?.keyPattern?.transactionRef) return; // concurrent delivery won
    throw createError;
  }

  const delivered = await deliverViaTelegram(userPhone, voucherCode, kasAmount);
  const intent: any = await PaymentIntentModel.findOne({ txRef: reference });
  if (intent) {
    intent.status = delivered ? 'DELIVERED' : 'PAID';
    intent.encryptedCode = delivered ? undefined : encryptVoucherCode(voucherCode);
    if (delivered) { intent.deliveredAt = new Date(); intent.deliveryChannel = 'telegram'; }
    await intent.save();
  }
  console.log(`[Voucher Created] Value: ${kasAmount} KAS | Phone: ${userPhone} | Ref: ${reference} | Telegram: ${delivered}`);
}

export const PaymentController = {
  /** 1. Create intent + initialize with the configured provider (PAYMENT_PROVIDER). */
  initializeVoucherPurchase: async (req: Request, res: Response) => {
    try {
      const { email, phone, amountNaira } = req.body;
      if (!email || !phone || !amountNaira || amountNaira < 3000) {
        return res.status(400).json({ error: 'Valid email, phone, and minimum amount of ₦3,000 required.' });
      }
      const provider = getPaymentProvider(req.body.provider);
      const tx_ref = newTxRef();
      const revealToken = newRevealToken();
      const redirect_url = req.body.redirect_url || `${req.headers.origin || 'https://mykasapp.com'}/`;

      await PaymentIntentModel.create({
        txRef: tx_ref, provider: provider.name, email, phone, amountNaira,
        revealTokenHash: hashRevealToken(revealToken), status: 'PENDING',
        expiresAt: new Date(Date.now() + REVEAL_TOKEN_TTL_MS),
      });

      const { paymentUrl } = await provider.initialize({ email, phone, amountNaira, txRef: tx_ref, redirectUrl: redirect_url });
      // reveal_token is returned once, to the buyer who started checkout; the
      // frontend keeps it (memory/sessionStorage) and presents it on the
      // success page to reveal the code exactly once. Only its hash is stored.
      return res.status(200).json({ status: 'success', payment_url: paymentUrl, tx_ref, reveal_token: revealToken, provider: provider.name });
    } catch (error: any) {
      if (error instanceof ProviderNotConfiguredError) {
        return res.status(503).json({ error: 'Payments are not available yet.', provider: error.provider });
      }
      console.error('[Payment Init Error]:', error.response?.data || error.message);
      return res.status(500).json({ error: 'Internal payment initialization error' });
    }
  },

  /** 2. Paystack webhook: verify signature, fulfil exactly once, then 200. */
  handlePaystackWebhook: async (req: Request, res: Response) => {
    const rawBody: Buffer | undefined = (req as any).rawBody;
    const signature = req.headers['x-paystack-signature'] as string | undefined;
    if (!verifyPaystackSignature(rawBody, signature, process.env.PAYSTACK_SECRET_KEY || '')) {
      console.warn('[Paystack Webhook] Invalid or missing signature. Request rejected.');
      return res.sendStatus(401);
    }
    try {
      const event = req.body;
      if (event?.event !== 'charge.success') return res.sendStatus(200);
      const { amount, reference, metadata, currency } = event.data || {};
      if (!reference || typeof amount !== 'number' || !(amount > 0)) return res.sendStatus(200);
      if (currency && currency !== 'NGN') return res.sendStatus(200);
      await fulfilVoucherPurchase(reference, amount / 100, metadata?.user_phone || 'Unknown');
      return res.sendStatus(200);
    } catch (error: any) {
      console.error('[Paystack Webhook Processing Error]:', error);
      return res.sendStatus(500);
    }
  },

  /** Lenco webhook placeholder: 501 until account approval + written signature scheme. */
  handleLencoWebhook: async (_req: Request, res: Response) => res.sendStatus(501),

  /**
   * 3. Status + one-time reveal. Without the reveal token this stays
   * status-only. With a valid token (header x-reveal-token preferred) the
   * code is returned exactly once and the ciphertext is cleared.
   */
  verifyVoucherQuery: async (req: Request, res: Response) => {
    try {
      const tx_ref = req.query.tx_ref;
      if (!tx_ref) return res.status(400).json({ error: 'tx_ref is required' });
      const cleanTxRef = String(tx_ref);
      const voucher: any = await RechargeCardModel.findOne({ transactionRef: cleanTxRef });
      if (!voucher) return res.status(404).json({ error: 'Voucher not found or payment pending.' });

      const base = { status: 'success', redeemed: voucher.used, amountKas: voucher.amount, amountNaira: voucher.amountNaira };
      const token = (req.headers['x-reveal-token'] as string) || (req.query.reveal_token as string) || undefined;
      if (!token) return res.status(200).json(base);

      const intent: any = await PaymentIntentModel.findOne({ txRef: cleanTxRef });
      if (!intent) return res.status(200).json(base);
      const decision = decideReveal(intent, token);
      if (!decision.ok) return res.status(200).json({ ...base, reveal: decision.reason });

      const code = decryptVoucherCode(intent.encryptedCode);
      intent.status = 'REVEALED';
      intent.revealedAt = new Date();
      intent.deliveryChannel = 'web';
      intent.encryptedCode = undefined;
      await intent.save();
      return res.status(200).json({ ...base, voucherCode: code, redeemUrl: buildWhatsAppRedeemUrl(code), telegramUrl: 'https://t.me/MyKasappBot' });
    } catch (error: any) {
      console.error('[Verify Voucher Error]:', error);
      return res.status(500).json({ error: 'Failed to verify voucher' });
    }
  },
};
