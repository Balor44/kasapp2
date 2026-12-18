import mongoose, { Schema, Document } from 'mongoose';

// src/models/User.ts
export type UserRole = 'user' | 'merchant';

export interface IUser extends Document {
  phone: string;
  walletAddress?: string;
  wallet?: string;
  mnemonic: string;
  balance: number;
  balanceSompi?: string;
  appliedRefs?: string[];
  pin?: string;
  // NEW: chosen at signup. Existing users without the field read as 'user'.
  role?: UserRole;
  // NEW (optional, for later): shown to buyers on the confirm screen instead of a masked phone.
  businessName?: string;
  // Telegram identity linked to this phone-keyed user (same wallet/database as WhatsApp).
  // Stored as a string: Telegram ids can exceed Number.MAX_SAFE_INTEGER.
  telegramId?: string;
  telegramUsername?: string;
  telegramLinkedAt?: Date;
  referralCode?: string; referredBy?: string; referredAt?: Date; referralRewardPaidAt?: Date;
  referralRewardsPaidKas?: number; referralCount?: number;
  frozenAt?: Date; frozenReason?: string; frozenBy?: string;
  firstFundedAt?: Date; firstTxAt?: Date; lastActiveAt?: Date; lastDepositCheckAt?: Date; createdAt?: Date;
}

const UserSchema = new Schema<IUser>({
  phone: { type: String, required: true, unique: true },
  walletAddress: { type: String },
  wallet: { type: String },
  mnemonic: { type: String, required: true },
  balance: { type: Number, default: 0 },
  // Exact balance in whole sompi, as a string. `balance` is kept only for display and old code.
  balanceSompi: { type: String },
  // Idempotency references of balance changes already applied (see services/ledger.ts).
  appliedRefs: { type: [String], default: [] },
  pin: { type: String, default: null },
  role: { type: String, enum: ['user', 'merchant'], default: 'user' },
  businessName: { type: String },
  // Sparse: existing WhatsApp-only users have no telegramId and must not collide.
  telegramId: { type: String, unique: true, sparse: true },
  telegramUsername: { type: String },
  telegramLinkedAt: { type: Date },
  referralCode: { type: String, unique: true, sparse: true },
  referredBy: { type: String }, referredAt: { type: Date }, referralRewardPaidAt: { type: Date },
  referralRewardsPaidKas: { type: Number, default: 0 }, referralCount: { type: Number, default: 0 },
  frozenAt: { type: Date }, frozenReason: { type: String }, frozenBy: { type: String },
  firstFundedAt: { type: Date }, firstTxAt: { type: Date }, lastActiveAt: { type: Date },
  lastDepositCheckAt: { type: Date }, createdAt: { type: Date, default: Date.now }
});

export const UserModel = mongoose.model<IUser>('User', UserSchema);
