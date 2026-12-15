import { Schema, model, Document } from 'mongoose';

/**
 * A voucher-purchase intent created BEFORE redirecting the buyer to a payment
 * provider. It binds the provider reference to the buyer and to a one-time
 * reveal token (only its SHA-256 hash is stored), so the plaintext voucher
 * code created by the webhook can be shown exactly once on the checkout
 * success page — or delivered on Telegram — without ever being stored or
 * returned by an unauthenticated status endpoint.
 */
export interface IPaymentIntent extends Document {
  txRef: string;
  provider: string;
  email?: string;
  phone: string;
  amountNaira: number;
  revealTokenHash: string;
  status: 'PENDING' | 'PAID' | 'REVEALED' | 'DELIVERED' | 'EXPIRED';
  /** AES-256-GCM encrypted voucher code, set by the webhook; cleared on reveal/delivery. */
  encryptedCode?: string;
  revealedAt?: Date;
  deliveredAt?: Date;
  deliveryChannel?: 'web' | 'telegram';
  expiresAt: Date;
  createdAt: Date;
}

const PaymentIntentSchema = new Schema<IPaymentIntent>({
  txRef: { type: String, required: true, unique: true },
  provider: { type: String, required: true },
  email: { type: String },
  phone: { type: String, required: true },
  amountNaira: { type: Number, required: true },
  revealTokenHash: { type: String, required: true },
  status: { type: String, enum: ['PENDING', 'PAID', 'REVEALED', 'DELIVERED', 'EXPIRED'], default: 'PENDING' },
  encryptedCode: { type: String },
  revealedAt: { type: Date },
  deliveredAt: { type: Date },
  deliveryChannel: { type: String, enum: ['web', 'telegram'] },
  expiresAt: { type: Date, required: true },
  createdAt: { type: Date, default: Date.now },
});

export const PaymentIntentModel = model<IPaymentIntent>('PaymentIntent', PaymentIntentSchema);
