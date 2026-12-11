import mongoose, { Schema, Document, Types } from 'mongoose';

// PENDING     QR created, waiting for a buyer
// PROCESSING  a buyer confirmed with their PIN and the transfer is in flight (claimed atomically)
// PAID        transfer done, merchant credited
// FAILED      reserved for manual/ops use
// CANCELLED   reserved (merchant cancels)
// Expiry is checked by time (expiresAt), not by a status flip, so there is no cron to keep running.
export type PaymentRequestStatus = 'PENDING' | 'PROCESSING' | 'PAID' | 'FAILED' | 'CANCELLED';

export interface IPaymentRequest extends Document {
  code: string;
  merchantId: Types.ObjectId;
  merchantPhone: string;
  merchantAddress: string;
  amountNaira: number;
  amountSompi: string; // exact, locked when the QR is created
  rateNgnPerKas: number; // rate used for the lock, for records/disputes
  status: PaymentRequestStatus;
  expiresAt: Date;
  buyerId?: Types.ObjectId;
  buyerPhone?: string;
  txid?: string;
  opKey?: string;
  paidAt?: Date;
  createdAt: Date;
}

const PaymentRequestSchema = new Schema<IPaymentRequest>({
  code: { type: String, required: true, unique: true, index: true },
  merchantId: { type: Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  merchantPhone: { type: String, required: true },
  merchantAddress: { type: String, required: true },
  amountNaira: { type: Number, required: true },
  amountSompi: { type: String, required: true },
  rateNgnPerKas: { type: Number, required: true },
  status: { type: String, enum: ['PENDING', 'PROCESSING', 'PAID', 'FAILED', 'CANCELLED'], default: 'PENDING', index: true },
  expiresAt: { type: Date, required: true },
  buyerId: { type: Schema.Types.ObjectId, ref: 'User' },
  buyerPhone: { type: String },
  txid: { type: String },
  opKey: { type: String },
  paidAt: { type: Date },
  createdAt: { type: Date, default: Date.now }
});

export const PaymentRequestModel = mongoose.model<IPaymentRequest>('PaymentRequest', PaymentRequestSchema);
