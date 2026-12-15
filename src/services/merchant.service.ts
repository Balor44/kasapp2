import crypto from 'crypto';
import QRCode from 'qrcode';
import { UserModel } from '../models/User';
import { PaymentRequestModel } from '../models/PaymentRequest';
import { nairaToKAS } from '../utils/price';
import { kasToSompi, formatKas } from '../utils/sompi';
import { userBalanceSompi } from '../utils/balance';
import { sendFromUser } from './payments';
import { sendWhatsAppNotification } from './whatsapp.service';
import { notifyUser, track, markFirstTx } from './pilot.service';

const TTL_SECONDS = Number(process.env.PAYMENT_REQUEST_TTL_SECONDS || 120);
const MAX_NAIRA = Number(process.env.MERCHANT_MAX_CHARGE_NAIRA || 5_000_000);
// No 0/O/1/I so codes are readable if someone has to type one.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

function newCode(): string {
  let code = '';
  for (let i = 0; i < 8; i++) code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
  return code;
}

const mask = (phone: string) => '•••' + String(phone).slice(-4);
const naira = (n: number) => '₦' + n.toLocaleString('en-NG');
const ttlLabel = () => (TTL_SECONDS % 60 === 0 ? `${TTL_SECONDS / 60} min` : `${TTL_SECONDS}s`);

function waLink(code: string): string {
  // WHATSAPP_BOT_NUMBER: the bot's WhatsApp number, digits only, with country code (e.g. 2348012345678)
  return `https://wa.me/${process.env.WHATSAPP_BOT_NUMBER}?text=${encodeURIComponent('PAY ' + code)}`;
}

export type CreateResult =
  | { ok: true; code: string; link: string; caption: string }
  | { ok: false; message: string };

export type PreviewResult =
  | { ok: true; requestId: string; message: string }
  | { ok: false; message: string };

export const MerchantService = {
  /** Merchant side: lock the KAS amount, store the request, return what the QR should encode. */
  async createPaymentRequest(merchant: any, amountNaira: number): Promise<CreateResult> {
    if (!merchant?.walletAddress) return { ok: false, message: '❌ Your wallet is not ready yet.' };
    if (!isFinite(amountNaira) || amountNaira <= 0) return { ok: false, message: '⚠️ Enter a valid amount in ₦, e.g. *charge 5000*.' };
    if (amountNaira > MAX_NAIRA) return { ok: false, message: `⚠️ The maximum single charge is ${naira(MAX_NAIRA)}.` };

    let kas: number;
    try {
      kas = await nairaToKAS(amountNaira);
    } catch (err) {
      console.error('[MERCHANT] rate lookup failed', err);
      return { ok: false, message: '⚠️ I could not get the live KAS rate just now. Please try again in a moment.' };
    }

    const amountSompi = kasToSompi(kas.toFixed(8));
    const expiresAt = new Date(Date.now() + TTL_SECONDS * 1000);

    let code = '';
    for (let attempt = 0; attempt < 3; attempt++) {
      code = newCode();
      try {
        await PaymentRequestModel.create({
          code,
          merchantId: merchant._id,
          merchantPhone: merchant.phone,
          merchantAddress: merchant.walletAddress,
          amountNaira,
          amountSompi: amountSompi.toString(),
          rateNgnPerKas: amountNaira / kas,
          status: 'PENDING',
          expiresAt
        });
        break;
      } catch (err: any) {
        if (err?.code === 11000 && attempt < 2) continue; // code collision, retry
        console.error('[MERCHANT] could not create payment request', err);
        return { ok: false, message: '❌ Could not create the payment request. Please try again.' };
      }
    }

    const caption =
      `🏪 *Pay ${naira(amountNaira)}*\n≈ ${formatKas(amountSompi)} KAS\n\n` +
      `Buyer: scan this QR with your phone camera, then tap *Send* in WhatsApp.\n` +
      `⏱ Valid for ${ttlLabel()}.\nCode: *${code}*`;

    return { ok: true, code, link: waLink(code), caption };
  },

  async buildQrPng(link: string): Promise<Buffer> {
    return QRCode.toBuffer(link, { type: 'png', width: 600, margin: 2, errorCorrectionLevel: 'M' });
  },

  /** Buyer side, step 1: validate the code and show the confirm screen. Moves no money. */
  async previewPayment(buyer: any, rawCode: string): Promise<PreviewResult> {
    const req = await PaymentRequestModel.findOne({ code: rawCode.toUpperCase() });
    if (!req) return { ok: false, message: '❌ I could not find that payment code. Ask the merchant for a fresh QR.' };
    if (req.status === 'PAID') return { ok: false, message: '✅ This payment was already completed.' };
    if (req.status !== 'PENDING' || req.expiresAt.getTime() <= Date.now()) {
      return { ok: false, message: '⏱️ This payment request has expired. Ask the merchant for a new QR.' };
    }
    if (String(req.merchantId) === String(buyer._id)) {
      return { ok: false, message: "You can't pay your own payment request." };
    }
    if (!buyer.pin) {
      return { ok: false, message: '⚠️ Set a security PIN first with */setpin [4-6 digits]*, then scan the QR again.' };
    }

    const amountSompi = BigInt(req.amountSompi);
    // Fast ledger check only. sendFromUser is the authoritative balance check.
    if (userBalanceSompi(buyer) < amountSompi) {
      return {
        ok: false,
        message: `❌ Insufficient balance. This payment needs *${formatKas(amountSompi)} KAS* (${naira(req.amountNaira)}).`
      };
    }

    const merchant = await UserModel.findById(req.merchantId);
    const who = merchant?.businessName ? merchant.businessName : `merchant ${mask(req.merchantPhone)}`;

    return {
      ok: true,
      requestId: String(req._id),
      message:
        `💳 *Confirm payment*\n\nPay *${naira(req.amountNaira)}* (≈ *${formatKas(amountSompi)} KAS*) to ${who}.\n\n` +
        `Reply with your *PIN* to confirm, or *cancel*.`
    };
  },

  /** Buyer side, step 2 (after the PIN check): claim the request atomically, send, credit the merchant. */
  async settlePayment(buyer: any, requestId: string): Promise<string> {
    const claimed = await PaymentRequestModel.findOneAndUpdate(
      { _id: requestId, status: 'PENDING', expiresAt: { $gt: new Date() } },
      { $set: { status: 'PROCESSING', buyerId: buyer._id, buyerPhone: buyer.phone } },
      { new: true }
    );
    if (!claimed) return '⏱️ This payment request expired or was already used. Ask the merchant for a new QR.';

    const amountSompi = BigInt(claimed.amountSompi);
    const outcome = await sendFromUser(buyer, claimed.merchantAddress, formatKas(amountSompi, 8), { recipientLabel: `merchant ${mask(claimed.merchantPhone)}` });

    if (outcome.status === 'REJECTED') {
      // Nothing left the wallet: put the request back so the same QR can still be paid until it expires.
      await PaymentRequestModel.updateOne(
        { _id: claimed._id, status: 'PROCESSING' },
        { $set: { status: 'PENDING' }, $unset: { buyerId: '', buyerPhone: '' } }
      );
      return outcome.reason === 'INSUFFICIENT'
        ? `❌ Insufficient balance. This payment needs *${formatKas(amountSompi)} KAS*.`
        : `❌ *Payment failed.* Your KAS was not deducted.\n${outcome.message || ''}`.trim();
    }

    if (outcome.status === 'PENDING') {
      // Leave the request in PROCESSING: the outcome is unknown, so it must not be reusable.
      return '⏳ *Payment submitted.* We are confirming it on the network. You will not be charged twice, and if it did not go through your KAS is returned automatically.';
    }

    const txid = outcome.op.txids[outcome.op.txids.length - 1];
    await PaymentRequestModel.updateOne(
      { _id: claimed._id },
      { $set: { status: 'PAID', txid, opKey: outcome.op.key, paidAt: new Date() } }
    );

    // The money is on chain. Failures below must never turn the buyer's success into an error.
    try {
      const { ledger } = await import('./ledger.mongo');
      await ledger.credit(String(claimed.merchantId), amountSompi, `recv:${outcome.op.key}`);
    } catch (err) {
      console.error('[MERCHANT] LEDGER CREDIT FAILED, needs reconciliation:', claimed.code, outcome.op.key, err);
    }

    await markFirstTx(buyer);
    await track('merchant_sale', buyer, { code: claimed.code, amountNaira: claimed.amountNaira });
    try {
      const merchantUser: any = await UserModel.findById(claimed.merchantId);
      await notifyUser(merchantUser || { phone: claimed.merchantPhone },
        `💰 *Payment received*\n\n${naira(claimed.amountNaira)} (${formatKas(amountSompi)} KAS)\nFrom: ${mask(buyer.phone)}\nCode: ${claimed.code}\nTXID: \`${txid}\`\n\nSee */sales* for your history.`);
    } catch (err) { console.error('[MERCHANT] merchant notification failed', err); }

    return (
      `✅ *Payment successful!*\n\nPaid *${naira(claimed.amountNaira)}* (${formatKas(amountSompi)} KAS) to merchant ${mask(claimed.merchantPhone)}.\n` +
      `TXID: \`${txid}\``
    );
  }
};
