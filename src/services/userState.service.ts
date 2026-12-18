import Redis from 'ioredis';
import dotenv from 'dotenv';


dotenv.config();


// Connect to Redis (Cloud URL in production, local for testing)
const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';
// Managed Redis (e.g. Upstash) requires TLS. Passing the rediss:// URL alone
// is not always enough for ioredis — without explicit TLS options (including
// SNI servername) the endpoint resets the handshake (read ECONNRESET).
const redisUrl = new URL(REDIS_URL);
export const redisClient = new Redis(REDIS_URL, {
  ...(redisUrl.protocol === 'rediss:'
    ? { tls: { servername: redisUrl.hostname } }
    : {}),
  family: 0,
  // Managed Redis (Upstash) does not answer ioredis's INFO ready check the
  // way a self-hosted server does; with it on, the client connects but never
  // becomes ready and commands queue forever (ping times out, no errors).
  enableReadyCheck: false,
});


redisClient.on('error', (err) => {
  // Log message only: the full error object carries command args, which on
  // AUTH failure include the Redis password.
  console.error('Redis connection error:', err.message);
});


// 1. COMBINED INTERFACE
export interface UserState {
  step: string;
  
  // Existing fields for recurring payments
  draftSub?: any;
  cancelList?: any[];
  cancelSubId?: string;
  
  // New fields for NLP & Transactions
  intent?: string;      // e.g., 'send_crypto', 'buy_airtime'
  amount?: number;      // e.g., 50 (KAS) or 2000 (NGN)
  recipient?: string;   // Kaspa address or phone number
  provider?: string;     // MTN, Airtel, etc.
  retries?: number;     // Track invalid PIN attempts
  meterNumber?: string;  // For electricity payments
  targetPhone?: string;  // For third-party recharges
  smartcardNumber?: string; // For Cable Subscriptions
  availableDataPlans?: any[];
  selectedVariationCode?: string;
  command?: string;     // money command awaiting PIN confirmation
  // Telegram adapter: money-out command held while awaiting PIN confirmation.
  pendingCommand?: string;
  // Admin withdraw/sweep held while awaiting the admin's PIN (command only, never the PIN).
  pendingAdminCommand?: string;
  // Role toggle: target role awaiting YES/NO confirmation.
  pendingRole?: 'user' | 'merchant';
  // Address shown at PIN confirmation for a .k/.kas name; re-checked before signing.
  resolvedRecipientAddress?: string;
}


// Sessions expire after 5 minutes (300 seconds) of inactivity for security
const SESSION_TTL = 300; 


// 2. REDIS STATE FUNCTIONS
export async function getUserState(phone: string): Promise<UserState> {
  try {
    const data = await redisClient.get(`kasapp:state:${phone}`);
    if (!data) {
      // Default to IDLE so the AI Intent Parser knows to take over
      return { step: 'IDLE' };
    }
    return JSON.parse(data) as UserState;
  } catch (error) {
    console.error(`Error fetching state for ${phone}:`, error);
    return { step: 'IDLE' }; // Safe fallback
  }
}


export async function saveUserState(phone: string, state: UserState): Promise<void> {
  try {
    await redisClient.set(
      `kasapp:state:${phone}`,
      JSON.stringify(state),
      'EX',
      SESSION_TTL
    );
  } catch (error) {
    console.error(`Error saving state for ${phone}:`, error);
  }
}


export async function clearUserState(phone: string): Promise<void> {
  try {
    await redisClient.del(`kasapp:state:${phone}`);
  } catch (error) {
    console.error(`Error clearing state for ${phone}:`, error);
  }
}
