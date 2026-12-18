import { Router, Request, Response } from 'express';
import express from 'express';
import crypto from 'crypto';
import { getUserState, saveUserState, clearUserState, redisClient } from '../services/userState.service';
import { parseWhatsAppMessage } from '../services/aiParser';
import { WhatsAppService } from '../services/whatsapp.service';
import { UserModel } from '../models/User';
import { ChatbotService } from '../services/chatbot.service';
import { KaspaService } from '../wallet/kaspa.service';
import { resolveNameRecipient, isNameRecipient } from '../services/chatbot.service';
import { ReceiptService } from '../services/receipt.service';
import { VtpassService } from '../services/vtpass.service';
import { PriceService } from '../services/price.service';
import { getOperatorSeed } from '../utils/operator';
import { normalizePhone } from '../utils/phone';
import { acquireLock, releaseLock } from '../utils/lock';
import { enterMessage } from '../utils/requestContext';
import { payBillFromUser } from '../services/payments';
// NEW (merchant route)
import { MerchantService } from '../services/merchant.service';
import { sendWhatsAppImage } from '../services/whatsappMedia';
import { verifyPinWithLockout, pinVerdictMessage, moneyCommandAllowed } from '../services/pinGuard';
import { confirmationSummary } from '../services/pilot.service';
import { whatsappMenu, WHATSAPP_MENU_ACTIONS, naturalAlias, helpText } from '../utils/menu';

const router = Router();

const VERIFY_TOKEN = process.env.WHATSAPP_VERIFY_TOKEN;
const APP_SECRET = process.env.WHATSAPP_APP_SECRET;

// NEW (merchant route): create a payment request and send the QR image to the merchant
async function sendPaymentRequest(merchant: any, phone: string, amountNaira: number) {
  const created = await MerchantService.createPaymentRequest(merchant, amountNaira);
  if (!created.ok) {
    await WhatsAppService.sendMessage(phone, created.message);
    return;
  }
  const png = await MerchantService.buildQrPng(created.link);
  await sendWhatsAppImage(phone, png, created.caption);
}

async function sendWhatsAppMenu(phone: string, menu: 'main' | 'bills' | 'vouchers' | 'more', role?: string, intro?: string) {
  const titles = { main: '⚡ *Kasapp Menu* ⚡\nTap an option below. You can also just type what you want, like *balance* or *history*.', bills: '📱 *Bills*\nTap a bill, or type it in full, like `airtime MTN 08012345678 1000`.', vouchers: '🎟️ *Vouchers*\nTap an option below.', more: '✨ *More features*\nTap an option below.' };
  await WhatsAppService.sendInteractiveList(phone, intro || titles[menu], 'Open Menu ☰', whatsappMenu(menu, role));
}

// =========================================================================
// 1. SIGNATURE VERIFICATION MIDDLEWARE (With Enhanced Logging)
// =========================================================================
const verifyMetaSignature = (req: Request, res: Response, buf: Buffer, encoding: string) => {
  console.log('\n[WEBHOOK] 📥 Incoming POST request from Meta...');

  const signature = req.headers['x-hub-signature-256'] as string;
  if (!signature) {
    console.error('[WEBHOOK_REJECTED] ❌ No x-hub-signature-256 header provided by Meta');
    throw new Error('No signature provided');
  }

  if (!APP_SECRET) {
    console.error('[WEBHOOK_REJECTED] ❌ Server misconfiguration: Missing WHATSAPP_APP_SECRET in Railway variables');
    throw new Error('Server misconfiguration: Missing APP_SECRET');
  }

  const expectedSignature = `sha256=${crypto.createHmac('sha256', APP_SECRET).update(buf).digest('hex')}`;

  const sigBuf = Buffer.from(signature);
  const expectedSigBuf = Buffer.from(expectedSignature);

  if (sigBuf.length !== expectedSigBuf.length || !crypto.timingSafeEqual(sigBuf, expectedSigBuf)) {
    console.error('[WEBHOOK_REJECTED] ❌ Signature mismatch!');
    throw new Error('Invalid signature');
  }

  console.log('[WEBHOOK] ✅ Meta Signature securely verified!');
};

// =========================================================================
// 2. META VERIFICATION ENDPOINT (GET)
// =========================================================================
router.get('/webhook', (req: Request, res: Response) => {
  const verifyToken = process.env.WHATSAPP_VERIFY_TOKEN;
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];

  if (mode === 'subscribe' && token === verifyToken) {
    console.log('[WEBHOOK] ✅ Meta GET verification successful.');
    res.status(200).send(challenge);
  } else {
    console.log('[WEBHOOK] ❌ Meta GET verification failed. Token mismatch.');
    res.sendStatus(403);
  }
});

// =========================================================================
// 3. META EVENT RECEIVER (POST)
// =========================================================================
router.post(
  '/webhook',
  express.raw({ type: 'application/json', verify: verifyMetaSignature }),
  async (req: Request, res: Response) => {
    // Immediately acknowledge receipt to Meta
    res.sendStatus(200);

    try {
      const bodyText = req.body.toString();
      console.log('[WEBHOOK] Payload received.'); // body may contain PINs/voucher codes: never log it

      const body = JSON.parse(bodyText);
      if (body.object !== 'whatsapp_business_account') {
        console.log(`[WEBHOOK] Ignored non-whatsapp object: ${body.object}`);
        return;
      }

      for (const entry of body.entry || []) {
        for (const change of entry.changes || []) {
          const value = change.value;

          // Log status updates (read/delivered receipts) so we know Meta is talking to us
          if (value?.statuses) {
            console.log(`[WEBHOOK] 📩 Status Update: Message ${value.statuses[0].status} for ${value.statuses[0].recipient_id}`);
            continue;
          }

          if (!value?.messages || value.messages.length === 0) continue;

          const message = value.messages[0];
          const rawSenderPhone = message.from;
          const senderPhone = normalizePhone(rawSenderPhone);
          const messageId = message.id;
          enterMessage(messageId);

          // Anti-Replay Guard
          if (messageId) {
            const isNewMessage = await redisClient.set(`kasapp:msg_seen:${messageId}`, '1', 'EX', 86400, 'NX');
            if (!isNewMessage) {
              console.log(`[WEBHOOK] 🛑 Duplicate message detected & dropped: ${messageId}`);
              continue;
            }
          }

          // ---------------------------------------------------------------
          // Interactive Button & List Menu Click Handler
          // ---------------------------------------------------------------
          if (message.type === 'interactive') {
            const buttonId = message.interactive.button_reply?.id || message.interactive.list_reply?.id;
            let command = '';
            if (buttonId === 'role_user') command = 'role:user';
            else if (buttonId === 'role_merchant') command = 'role:merchant';
            else {
              const action = buttonId ? WHATSAPP_MENU_ACTIONS[buttonId] : undefined;
              if (action?.kind === 'submenu') {
                const menuUser = await UserModel.findOne({ phone: { $in: [senderPhone, rawSenderPhone] } });
                await sendWhatsAppMenu(senderPhone, action.menu, menuUser?.role);
                continue;
              }
              if (action?.kind === 'prompt') { await WhatsAppService.sendMessage(senderPhone, action.text); continue; }
              if (action?.kind === 'command') command = action.command;
            }

            if (command) {
              message.type = 'text';
              message.text = { body: command };
            } else {
              continue;
            }
          }

          // ---------------------------------------------------------------
          // Text Message & State Machine Handler
          // ---------------------------------------------------------------
          if (message.type === 'text') {
            const textBody = message.text.body.trim();
            const userState = (await getUserState(senderPhone)) || {};

            // Security Logging (Redact PINs)
            if (
              userState.step === 'AWAITING_PIN' || userState.step === 'AWAITING_ADMIN_PIN' || userState.step === 'AWAITING_NEW_PIN' || userState.step === 'AWAITING_EXPORT_PIN' || userState.step === 'CONFIRM_SUB' ||
              /^\/(setpin|redeem)\b/i.test(textBody) || /^redeem\b/i.test(textBody)
            ) {
              console.log(`[Received Text] ${senderPhone}: "***REDACTED***"`);
            } else {
              console.log(`[Received Text] ${senderPhone}: "${textBody.replace(/KASP-[A-Z0-9-]+/gi, 'KASP-[redacted]')}"`);
            }

            // User Lookup / Auto-Provisioning
            let user = await UserModel.findOne({
              phone: { $in: [senderPhone, rawSenderPhone, senderPhone.replace('+', '')] }
            });

            // ---------------------------------------------------------------
            // NEW: Signup. Unknown number must pick User or Merchant BEFORE the wallet is created.
            // Any first message (Hi / Hello / Start / anything) triggers the picker.
            // ---------------------------------------------------------------
            if (!user) {
              const lower = textBody.toLowerCase();
              const awaitingRole = (userState as any).step === 'AWAITING_ROLE';
              const picked: 'user' | 'merchant' | null =
                lower === 'role:merchant' || (awaitingRole && lower === 'merchant') ? 'merchant'
                : lower === 'role:user' || (awaitingRole && lower === 'user') ? 'user'
                : null;

              if (!picked) {
                await saveUserState(senderPhone, { step: 'AWAITING_ROLE' } as any);
                await WhatsAppService.sendInteractiveButtons(
                  senderPhone,
                  '👋 *Welcome to Kasapp!*\n\nHow would you like to sign up?',
                  [
                    { id: 'role_user', title: '👤 User' },
                    { id: 'role_merchant', title: '🏪 Merchant' }
                  ]
                );
                continue;
              }

              await WhatsAppService.sendMessage(senderPhone, '🔄 Generating your secure Kaspa wallet on-chain... Please wait.');
              try {
                const newWallet = await KaspaService.createEncryptedWallet();
                user = new UserModel({
                  phone: senderPhone,
                  walletAddress: newWallet.address,
                  mnemonic: newWallet.encryptedSeed,
                  pin: null,
                  role: picked
                });
                await user.save();
                await saveUserState(senderPhone, { step: 'AWAITING_NEW_PIN' });
                const roleLine =
                  picked === 'merchant'
                    ? '\n\n🏪 *Merchant account:* once your PIN is set, send *charge 5000* to request ₦5,000 from a buyer.'
                    : '';
                await WhatsAppService.sendMessage(
                  senderPhone,
                  `🎉 *Welcome to Kasapp!*\n\nI just generated a brand new, secure Kaspa wallet connected directly to this phone number.\n\n📍 *Your Address:* \`${newWallet.address}\`${roleLine}\n\nTo lock and secure your funds, please reply with a *new 4 to 6 digit PIN*:`
                );
                continue;
              } catch (error) {
                console.error('[WALLET_GEN_ERROR]', error);
                await WhatsAppService.sendMessage(senderPhone, '❌ Failed to generate your wallet. Please try again later.');
                continue;
              }
            }

            // Global Escape Hatch
            if (['cancel', 'exit', 'stop', 'quit'].includes(textBody.toLowerCase())) {
              if (userState.step) {
                await clearUserState(senderPhone);
                await WhatsAppService.sendMessage(senderPhone, '🚫 Operation cancelled.');
                continue;
              }
            }

            // ===============================================================
            // NEW: MERCHANT ROUTE INTERCEPTORS
            // (Before the state machine on purpose: a buyer who scans a QR while
            // stuck in some other step still works.)
            // ===============================================================

            // Buyer scanned a merchant QR: "PAY K7X9Q2MD"
            const payMatch = textBody.match(/^pay\s+([A-Za-z0-9]{8})$/i);
            if (payMatch) {
              const preview = await MerchantService.previewPayment(user, payMatch[1]);
              if (!preview.ok) {
                await WhatsAppService.sendMessage(senderPhone, preview.message);
                continue;
              }
              await saveUserState(senderPhone, { step: 'AWAITING_PIN', intent: 'PAY_MERCHANT', requestId: preview.requestId } as any);
              await WhatsAppService.sendMessage(senderPhone, preview.message);
              continue;
            }

            // /merchant, /user, /switchrole, /settings fall through to the shared core (confirm step).

            // Merchant: "charge 5000" or just "charge"
            const chargeMatch = textBody.match(/^\/?charge\s+([\d,]+(?:\.\d{1,2})?)$/i);
            if (chargeMatch || ['charge', '/charge'].includes(textBody.toLowerCase())) {
              if (user.role !== 'merchant') {
                await WhatsAppService.sendMessage(
                  senderPhone,
                  'Payment requests are a merchant feature. Send */merchant* and reply YES to switch this account to a merchant account.'
                );
                continue;
              }
              if (!chargeMatch) {
                await saveUserState(senderPhone, { step: 'AWAITING_CHARGE_AMOUNT' } as any);
                await WhatsAppService.sendMessage(senderPhone, '🏪 Enter the amount in ₦ (e.g. *5000*), or type *cancel*:');
                continue;
              }
              try {
                await sendPaymentRequest(user, senderPhone, Number(chargeMatch[1].replace(/,/g, '')));
              } catch (err) {
                console.error('[CHARGE_ERROR]', err);
                await WhatsAppService.sendMessage(senderPhone, '❌ Could not create the QR code. Please try again.');
              }
              continue;
            }

            if (['/receive','receive','deposit'].includes(textBody.toLowerCase()) && user.walletAddress) {
              try {
                const QRCode = (await import('qrcode')).default;
                const png = await QRCode.toBuffer(user.walletAddress, { type: 'png', width: 600, margin: 2 });
                await sendWhatsAppImage(senderPhone, png, `📥 Receive KAS\n${user.walletAddress}\nOnly send native KAS. Deposits notify you here.`);
              } catch {
                const result = await ChatbotService.processIncomingMessage(senderPhone, '/receive');
                await WhatsAppService.sendMessage(senderPhone, result);
              }
              continue;
            }
            if ((userState as any).step === 'AWAITING_SUPPORT') {
              const result = await ChatbotService.processIncomingMessage(senderPhone, textBody);
              await WhatsAppService.sendMessage(senderPhone, result);
              continue;
            }
            // Admin PIN confirmation is owned by the shared core (PIN never logged above).
            if ((userState as any).step === 'AWAITING_ADMIN_PIN') {
              const result = await ChatbotService.processIncomingMessage(senderPhone, textBody);
              await WhatsAppService.sendMessage(senderPhone, result);
              continue;
            }
            // Role toggle YES/NO confirmation is owned by the shared core.
            if ((userState as any).step === 'AWAITING_ROLE_CONFIRM') {
              const result = await ChatbotService.processIncomingMessage(senderPhone, textBody);
              await WhatsAppService.sendMessage(senderPhone, result);
              continue;
            }

            // ===============================================================
            // ACTIVE STATE MACHINE ROUTING
            // ===============================================================

            // NEW: Merchant typed the amount after tapping "Request Payment"
            if ((userState as any).step === 'AWAITING_CHARGE_AMOUNT') {
              const amt = Number(textBody.replace(/[₦,\s]/g, ''));
              if (!isFinite(amt) || amt <= 0) {
                await WhatsAppService.sendMessage(senderPhone, '⚠️ Enter a valid amount in ₦, e.g. *5000* (or type *cancel*).');
                continue;
              }
              await clearUserState(senderPhone);
              try {
                await sendPaymentRequest(user, senderPhone, amt);
              } catch (err) {
                console.error('[CHARGE_ERROR]', err);
                await WhatsAppService.sendMessage(senderPhone, '❌ Could not create the QR code. Please try again.');
              }
              continue;
            }

            // STEP 1: Awaiting Recipient for Send
            if (userState.step === 'AWAITING_RECIPIENT') {
              const recipient = textBody.trim();
              let resolvedAddress: string | undefined;
              let parentAddress: string | undefined;
              if (isNameRecipient(recipient)) {
                await WhatsAppService.sendMessage(senderPhone, `🔍 Resolving *${recipient.toLowerCase()}*...`);
                const resolved = await resolveNameRecipient(recipient);
                if (!resolved) {
                  await WhatsAppService.sendMessage(
                    senderPhone,
                    `❌ Could not resolve *${recipient.toLowerCase()}*. Please ensure the name is registered or enter a standard \`kaspa:q...\` address:`
                  );
                  continue;
                }
                resolvedAddress = resolved.address;
                parentAddress = resolved.parentAddress;
              }
              await saveUserState(senderPhone, { ...userState, step: 'AWAITING_PIN', recipient: recipient, resolvedRecipientAddress: resolvedAddress } as any);
              await WhatsAppService.sendMessage(senderPhone, await confirmationSummary(user, `/send ${recipient} ${userState.amount}`, { resolvedAddress, parentAddress }));
              continue;
            }

            // STEP 2: Awaiting Data Plan Selection
            if (userState.step === 'AWAITING_DATA_PLAN') {
              const selectedIndex = parseInt(textBody) - 1;
              const plans = userState.availableDataPlans || [];
              if (isNaN(selectedIndex) || selectedIndex < 0 || selectedIndex >= plans.length) {
                await WhatsAppService.sendMessage(senderPhone, `⚠️ Invalid selection. Please reply with a number between 1 and ${plans.length}.`);
                continue;
              }
              const selectedPlan = plans[selectedIndex];
              await saveUserState(senderPhone, {
                ...userState,
                step: 'AWAITING_PIN',
                amount: selectedPlan.variation_amount,
                selectedVariationCode: selectedPlan.variation_code
              });
              const displayTarget = userState.targetPhone === senderPhone ? 'this line' : `\`${userState.targetPhone}\``;
              await WhatsAppService.sendMessage(senderPhone, `Purchase *${selectedPlan.name}* for ${displayTarget}.\n\n` + await confirmationSummary(user, `/data ${(userState as any).network || ''} ${userState.targetPhone || senderPhone} ${selectedPlan.variation_amount}`));
              continue;
            }

            // STEP 3: Awaiting New PIN Setup
            if (userState.step === 'AWAITING_NEW_PIN') {
              const resultMessage = await ChatbotService.processIncomingMessage(senderPhone, `/setpin ${textBody}`);
              await clearUserState(senderPhone);
              await WhatsAppService.sendMessage(senderPhone, resultMessage);
              continue;
            }

            // STEP 4: Awaiting PIN for Seed Export
            if (userState.step === 'AWAITING_EXPORT_PIN') {
              const resultMessage = await ChatbotService.processIncomingMessage(senderPhone, textBody);
              await clearUserState(senderPhone);
              await WhatsAppService.sendMessage(senderPhone, resultMessage);
              continue;
            }

            // STEP 5: Awaiting PIN for On-Chain Transfers & Utilities
            if (userState.step === 'AWAITING_PIN') {
              if (!user.pin) {
                await clearUserState(senderPhone);
                await WhatsAppService.sendMessage(
                  senderPhone,
                  '⚠️ *Security PIN Required*\n\nYou have not set a transaction PIN. Reply with "Set my PIN" to create one.'
                );
                continue;
              }

              const verdict = await verifyPinWithLockout(user, senderPhone, textBody);
              if (!verdict.ok) {
                await clearUserState(senderPhone);
                await WhatsAppService.sendMessage(senderPhone, pinVerdictMessage(verdict));
                continue;
              }

              const lockKey = `kasapp:tx_lock:${senderPhone}`;
              const lockToken = await acquireLock(redisClient as any, lockKey, 180_000);
              if (!lockToken) {
                await WhatsAppService.sendMessage(senderPhone, '⏳ Processing in progress... Please wait a few seconds before trying again.');
                continue;
              }

              try {
                // Money command confirmed by PIN (slash/NL commands gated in ChatbotService).
                if ((userState as any).intent === 'COMMAND' && (userState as any).command) {
                  const command = (userState as any).command as string;
                  const expectedResolvedAddress = (userState as any).resolvedRecipientAddress as string | undefined;
                  await clearUserState(senderPhone);
                  const result = await ChatbotService.processIncomingMessage(senderPhone, command, { pinVerified: true, expectedResolvedAddress });
                  await WhatsAppService.sendMessage(senderPhone, result);
                  continue;
                }

                // NEW: Merchant QR payment. Placed BEFORE the "Processing..." message to save a round trip.
                if ((userState as any).intent === 'PAY_MERCHANT') {
                  const result = await MerchantService.settlePayment(user, (userState as any).requestId as string);
                  await clearUserState(senderPhone);
                  await WhatsAppService.sendMessage(senderPhone, result);
                  continue;
                }

                await WhatsAppService.sendMessage(senderPhone, '🔄 Processing your transaction...');

                // Send KAS Execution
                if (userState.intent === 'SEND_KAS') {
                  const targetRecipient = userState.recipient;
                  const targetAmount = userState.amount;

                  if (!targetRecipient || !targetAmount) {
                    await clearUserState(senderPhone);
                    await WhatsAppService.sendMessage(senderPhone, `❌ Transaction session expired or missing details. Please start over.`);
                    continue;
                  }

                  const rawResponse = await ChatbotService.processIncomingMessage(
                    senderPhone,
                    `/send ${targetRecipient} ${targetAmount}`,
                    { pinVerified: true, expectedResolvedAddress: (userState as any).resolvedRecipientAddress }
                  );

                  if (rawResponse.includes('TXID:') || rawResponse.includes('Successful') || /([a-f0-9]{64})/i.test(rawResponse)) {
                    const txMatch = rawResponse.match(/(?:TXID:\*?\s*|txid:\s*)([a-f0-9]{64})/i) || rawResponse.match(/([a-f0-9]{64})/i);
                    const txId = txMatch ? txMatch[1] : null;

                    const balMatch = rawResponse.match(/(?:balance is \*?|balance:\s*)([0-9.]+)\s*KAS/i);
                    const newBalance = balMatch ? balMatch[1] : null;

                    const beautifulReceipt = ReceiptService.formatSendKasReceipt({
                      amount: targetAmount,
                      recipient: targetRecipient,
                      txId: txId,
                      newBalance: newBalance
                    });

                    await clearUserState(senderPhone);
                    await WhatsAppService.sendInteractiveButtons(senderPhone, beautifulReceipt, [
                      { id: 'menu_wallet', title: '🔐 Check Balance' },
                      { id: 'menu_send', title: '💸 Send Again' },
                      { id: 'menu_main', title: '☰ Menu' }
                    ]);

                    // Receiver Notification
                    try {
                      const receiver = await UserModel.findOne({
                        phone: { $in: [targetRecipient, normalizePhone(targetRecipient)] }
                      });
                      if (receiver) {
                        const receiverAlert =
                          `🔔 *CREDIT ALERT*\n━━━━━━━━━━━━━━━━━━━━\nYou just received *${targetAmount} KAS*!\n\n` +
                          `*From:* \`${senderPhone}\`\n*TXID:* \`${txId ? txId.slice(0, 8) + '...' + txId.slice(-8) : 'Confirmed'}\`\n\n` +
                          `_Check your balance to see your updated funds._ 🚀`;
                        await WhatsAppService.sendInteractiveButtons(receiver.phone, receiverAlert, [
                          { id: 'menu_wallet', title: '🔐 Check Balance' }
                        ]);
                      }
                    } catch (alertErr) {}
                    continue;
                  } else {
                    await clearUserState(senderPhone);
                    await WhatsAppService.sendMessage(senderPhone, rawResponse || `❌ Transaction failed.`);
                    continue;
                  }
                }

                // Utilities Execution (Airtime, Data, TV, Electricity)
                if (userState.intent && ['BUY_AIRTIME', 'BUY_DATA', 'PAY_ELECTRICITY', 'BUY_TV'].includes(userState.intent as string)) {
                  const amountNgn = Number(userState.amount);
                  const provider = userState.provider || 'MTN';

                  let formattedPhone = userState.targetPhone || senderPhone;
                  if (formattedPhone.startsWith('234')) formattedPhone = '0' + formattedPhone.substring(3);
                  else if (formattedPhone.startsWith('+234')) formattedPhone = '0' + formattedPhone.substring(4);

                  let target: string = formattedPhone;
                  if (userState.intent === 'PAY_ELECTRICITY') target = userState.meterNumber || ``;
                  if (userState.intent === 'BUY_TV') target = userState.smartcardNumber || ``;

                  await WhatsAppService.sendMessage(senderPhone, '🔄 Fetching real-time Kaspa exchange rates...');
                  const liveKasExchangeRate = await PriceService.getKaspaToNairaRate();
                  const spreadRate = liveKasExchangeRate * 0.98;
                  const kasCost = +(amountNgn / spreadRate).toFixed(4);

                  await WhatsAppService.sendMessage(
                    senderPhone,
                    `📉 Live Rate: 1 KAS = ₦${spreadRate.toFixed(2)}\n🔄 Deducting *${kasCost} KAS* (₦${amountNgn}) for ${provider}...`
                  );

                  const billKind = userState.intent === 'BUY_AIRTIME' ? 'airtime'
                    : userState.intent === 'BUY_DATA' ? 'data'
                    : userState.intent === 'PAY_ELECTRICITY' ? 'electricity' : 'cable';

                  const outcome = await payBillFromUser(user, kasCost, {
                    provider: 'VTPASS',
                    kind: billKind,
                    network: provider,
                    target,
                    amountNaira: amountNgn,
                    variationCode: userState.selectedVariationCode,
                    customerPhone: userState.intent === 'PAY_ELECTRICITY' ? senderPhone : formattedPhone,
                  });

                  await clearUserState(senderPhone);

                  if (outcome.status === 'REJECTED') {
                    await WhatsAppService.sendMessage(
                      senderPhone,
                      outcome.reason === 'INSUFFICIENT'
                        ? `❌ Not enough balance. You need ${kasCost} KAS.`
                        : `❌ Payment failed. ${outcome.message || ''}`.trim()
                    );
                  } else if (outcome.status === 'PENDING') {
                    await WhatsAppService.sendMessage(
                      senderPhone,
                      `⏳ Your ${provider} payment is being confirmed. You will not be charged twice, and if it fails your KAS is returned automatically.`
                    );
                  } else {
                    const typeMap = { BUY_AIRTIME: 'AIRTIME', BUY_DATA: 'DATA', PAY_ELECTRICITY: 'ELECTRICITY', BUY_TV: 'TV' } as const;
                    const beautifulReceipt = ReceiptService.formatBillReceipt({
                      type: typeMap[userState.intent as keyof typeof typeMap],
                      provider: provider,
                      target: target || 'Unknown Target',
                      amountNgn,
                      reference: outcome.op.providerRef,
                      token: null,
                      kasDeducted: kasCost
                    });
                    await WhatsAppService.sendInteractiveButtons(senderPhone, beautifulReceipt, [
                      { id: 'menu_wallet', title: '🔐 Check Balance' },
                      { id: 'menu_bills', title: '📱 Pay Bills' }
                    ]);
                  }
                  continue;
                }
              } finally {
                await releaseLock(redisClient as any, lockKey, lockToken);
              }
            }

            // ===============================================================
            // DIRECT SLASH-COMMAND PASSTHROUGH (Bypasses AI completely)
            // ===============================================================
            if (textBody.startsWith('/')) {
              if (/^\/(send|voucher|airtime|data|electricity|cable|water|redeem|again)\b/i.test(textBody) && !(await moneyCommandAllowed(senderPhone))) {
                await WhatsAppService.sendMessage(senderPhone, '⚠️ Too many payment attempts. Please wait a minute and try again.');
                continue;
              }
              const directResponse = await ChatbotService.processIncomingMessage(senderPhone, textBody);
              await WhatsAppService.sendMessage(senderPhone, directResponse);
              continue;
            }

            // Plain-words aliases and menu: no slash commands needed on WhatsApp.
            {
              const alias = naturalAlias(textBody);
              const topicMatch = textBody.toLowerCase().match(/^(?:help|menu)\s+(send|bills|vouchers?|wallet|merchant|settings|more)$/);
              if (topicMatch) { await WhatsAppService.sendMessage(senderPhone, helpText(topicMatch[1])); continue; }
              if (alias?.kind === 'submenu') { await sendWhatsAppMenu(senderPhone, alias.menu, user.role); continue; }
              if (alias?.kind === 'prompt') { await WhatsAppService.sendMessage(senderPhone, alias.text); continue; }
              if (alias?.kind === 'command') {
                if (alias.command === '/help') {
                  await WhatsAppService.sendMessage(senderPhone, helpText('main'));
                  await sendWhatsAppMenu(senderPhone, 'main', user.role);
                  continue;
                }
                if (alias.command === '/receive' && user.walletAddress) {
                  try {
                    const QRCode = (await import('qrcode')).default;
                    const png = await QRCode.toBuffer(user.walletAddress, { type: 'png', width: 600, margin: 2 });
                    await sendWhatsAppImage(senderPhone, png, `📥 Receive KAS\n${user.walletAddress}\nOnly send native KAS. Deposits notify you here.`);
                  } catch { await WhatsAppService.sendMessage(senderPhone, await ChatbotService.processIncomingMessage(senderPhone, '/receive')); }
                  continue;
                }
                const aliasReply = await ChatbotService.processIncomingMessage(senderPhone, alias.command);
                await WhatsAppService.sendMessage(senderPhone, aliasReply);
                continue;
              }
              // Deterministic forms the core understands (status/again/setpin/redeem/send/bills with details)
              if (/^(status\s+\S+|again\s+\d+\s+[\d.]+|setpin\s+\d{4,6}(\s+\d{4,6})?)$/i.test(textBody)) {
                const reply = await ChatbotService.processIncomingMessage(senderPhone, textBody);
                await WhatsAppService.sendMessage(senderPhone, reply);
                continue;
              }
            }

            // ===============================================================
            // AI INTENT PARSER (Only for conversational plain text)
            // ===============================================================
            const rateLimitKey = `kasapp:ai_limit:${senderPhone}`;
            const reqCount = await redisClient.incr(rateLimitKey);
            if (reqCount === 1) await redisClient.expire(rateLimitKey, 60);
            if (reqCount > 10) {
              await WhatsAppService.sendMessage(
                senderPhone,
                "⚠️ You're sending messages a bit too quickly. Please wait a minute before chatting again."
              );
              continue;
            }

            const parsed = await parseWhatsAppMessage(textBody);
            console.log(`[AI Intent Result] ${parsed.intent}`); // parsed may contain a PIN: log intent only

            if (parsed.intent === 'GET_ADDRESS') {
              if (user?.walletAddress) {
                await WhatsAppService.sendMessage(
                  senderPhone,
                  `Here is your personal Kasapp deposit address! 👇\n\n\`${user.walletAddress}\`\n\n💡 *Tip: Only send native KAS to this address.*`
                );
              } else {
                await WhatsAppService.sendMessage(senderPhone, "We couldn't find your wallet address. Please contact support.");
              }
              continue;
            }

            if (parsed.intent === 'GET_SECRET_PHRASE') {
              const resultMessage = await ChatbotService.processIncomingMessage(senderPhone, '/export');
              await WhatsAppService.sendMessage(senderPhone, resultMessage);
              continue;
            }

            if (parsed.intent === 'SET_PIN') {
              if (parsed.pin) {
                const resultMessage = await ChatbotService.processIncomingMessage(senderPhone, `/setpin ${parsed.pin}`);
                await WhatsAppService.sendMessage(senderPhone, resultMessage);
                continue;
              }
              await saveUserState(senderPhone, { step: 'AWAITING_NEW_PIN' });
              await WhatsAppService.sendMessage(senderPhone, `🔐 Let's secure your wallet. Please reply with a new 4 to 6 digit PIN:`);
              continue;
            }

            if (parsed.intent === 'REDEEM_VOUCHER') {
              const code = parsed.voucherCode || textBody.replace(/redeem/i, '').trim();
              if (!code) {
                await WhatsAppService.sendMessage(senderPhone, '⚠️ Please provide the voucher code you want to redeem.\nExample: *Redeem KAS-123456*');
                continue;
              }
              await WhatsAppService.sendMessage(senderPhone, '🔄 Verifying your voucher...');
              const resultMessage = await ChatbotService.processIncomingMessage(senderPhone, `/redeem ${code}`);
              await WhatsAppService.sendMessage(senderPhone, resultMessage);
              if (resultMessage.includes('Successful') || resultMessage.includes('✅')) {
                await WhatsAppService.sendInteractiveButtons(senderPhone, 'What would you like to do next?', [
                  { id: 'menu_wallet', title: '🔐 Check Balance' }
                ]);
              }
              continue;
            }

            if (parsed.intent === 'SEND_KAS') {
              const amount = parsed.amount;
              if (!amount || isNaN(Number(amount)) || Number(amount) <= 0) {
                await WhatsAppService.sendMessage(senderPhone, '⚠️ Please specify a valid amount of KAS to send.\nExample: *Send 50 KAS to 08012345678*');
                continue;
              }

              let userBalance: number;
              try {
                userBalance = await KaspaService.getBalance(user.walletAddress || '');
              } catch (balanceError) {
                console.error('[SEND_KAS] Could not read on-chain balance:', balanceError);
                await WhatsAppService.sendMessage(senderPhone, "⚠️ I couldn't reach the Kaspa network just now, so I can't check your balance safely. Please try again in a minute.");
                continue;
              }
              if (Number(amount) > userBalance) {
                await WhatsAppService.sendMessage(senderPhone, `❌ Insufficient funds. You have ${userBalance} KAS, but tried to send ${amount} KAS.`);
                continue;
              }

              if (!parsed.recipient || parsed.recipient === '+' || parsed.recipient.trim() === '') {
                await saveUserState(senderPhone, { step: 'AWAITING_RECIPIENT', intent: 'SEND_KAS', amount: amount });
                await WhatsAppService.sendMessage(
                  senderPhone,
                  `Got it. You want to send *${amount} KAS*.\n\nPlease reply with the recipient's *Kaspa address*, *.k name* (alice.k), *.kas domain*, or *Phone number*:`
                );
                continue;
              }

              const finalRecipient = parsed.recipient.trim();
              let resolvedAddress: string | undefined;
              let parentAddress: string | undefined;
              if (isNameRecipient(finalRecipient)) {
                await WhatsAppService.sendMessage(senderPhone, `🔍 Resolving *${finalRecipient.toLowerCase()}*...`);
                const resolved = await resolveNameRecipient(finalRecipient);
                if (!resolved) {
                  await saveUserState(senderPhone, { step: 'AWAITING_RECIPIENT', intent: 'SEND_KAS', amount: amount });
                  await WhatsAppService.sendMessage(senderPhone, `❌ Could not resolve *${finalRecipient.toLowerCase()}*. Please reply with a valid Kaspa address or Phone number:`);
                  continue;
                }
                resolvedAddress = resolved.address;
                parentAddress = resolved.parentAddress;
              }
              await saveUserState(senderPhone, { step: 'AWAITING_PIN', intent: 'SEND_KAS', amount: amount, recipient: finalRecipient, resolvedRecipientAddress: resolvedAddress } as any);
              await WhatsAppService.sendMessage(senderPhone, await confirmationSummary(user, `/send ${finalRecipient} ${amount}`, { resolvedAddress, parentAddress }));
              continue;
            }

            if (parsed.intent === 'BUY_AIRTIME') {
              const amount = parsed.amount;
              const provider = (parsed.provider || 'MTN').toUpperCase();
              const targetPhone = parsed.targetPhone || parsed.recipient || senderPhone;
              if (!amount || isNaN(Number(amount)) || Number(amount) <= 0) {
                await WhatsAppService.sendMessage(senderPhone, '⚠️ Please specify a valid amount for airtime.\nExample: *Buy 1000 MTN airtime for 08012345678*');
                continue;
              }
              await saveUserState(senderPhone, { step: 'AWAITING_PIN', intent: 'BUY_AIRTIME', amount: amount, provider: provider, targetPhone: targetPhone });
              const displayTarget = targetPhone === senderPhone ? 'this line' : `\`${targetPhone}\``;
              await WhatsAppService.sendMessage(senderPhone, `Purchase *₦${amount} ${provider}* airtime for ${displayTarget}.\n\nPlease reply with your *Transaction PIN* to confirm:`);
              continue;
            }

            if (parsed.intent === 'BUY_DATA') {
              const provider = (parsed.provider || 'MTN').toUpperCase();
              const targetPhone = parsed.targetPhone || parsed.recipient || senderPhone;
              await WhatsAppService.sendMessage(senderPhone, `🔄 Fetching live data plans for ${provider}...`);
              const planResult = await VtpassService.getDataVariations(provider);
              if (!planResult.success || !planResult.variations?.length) {
                await WhatsAppService.sendMessage(senderPhone, `❌ Could not load ${provider} data plans right now. Please try again later.`);
                continue;
              }
              const availablePlans = planResult.variations.slice(0, 20);
              let messageText = `📡 *Select a ${provider} Data Plan*\n\nReply with the *number* of the plan you want:\n\n`;
              availablePlans.forEach((plan: any, index: number) => {
                messageText += `*${index + 1}.* ${plan.name} - ₦${plan.variation_amount}\n`;
              });
              await saveUserState(senderPhone, {
                step: 'AWAITING_DATA_PLAN',
                intent: 'BUY_DATA',
                provider: provider,
                targetPhone: targetPhone,
                availableDataPlans: availablePlans
              });
              await WhatsAppService.sendMessage(senderPhone, messageText);
              continue;
            }

            if (parsed.intent === 'PAY_ELECTRICITY') {
              const amount = parsed.amount;
              const provider = (parsed.provider || 'UNKNOWN').toUpperCase();
              if (!amount || !parsed.meterNumber) {
                await WhatsAppService.sendMessage(senderPhone, `⚠️ Please specify amount, provider, and meter number.\nExample: *Pay 5000 for IKEDC meter 123456789*`);
                continue;
              }
              await saveUserState(senderPhone, { step: 'AWAITING_PIN', intent: 'PAY_ELECTRICITY', amount: amount, provider: provider, meterNumber: parsed.meterNumber });
              await WhatsAppService.sendMessage(senderPhone, `Pay *₦${amount}* for ${provider} meter \`${parsed.meterNumber}\`.\n\nPlease reply with your *Transaction PIN* to confirm:`);
              continue;
            }

            if (parsed.intent === 'BUY_TV') {
              const amount = parsed.amount;
              const provider = (parsed.provider || 'UNKNOWN').toUpperCase();
              if (!amount || !parsed.smartcardNumber) {
                await WhatsAppService.sendMessage(senderPhone, `⚠️ Please specify amount, provider, and smartcard/IUC number.\nExample: *Pay 5000 for DSTV smartcard 1212121212*`);
                continue;
              }
              await saveUserState(senderPhone, { step: 'AWAITING_PIN', intent: 'BUY_TV', amount: amount, provider: provider, smartcardNumber: parsed.smartcardNumber });
              await WhatsAppService.sendMessage(senderPhone, `Pay *₦${amount}* for ${provider} smartcard \`${parsed.smartcardNumber}\`.\n\nPlease reply with your *Transaction PIN* to confirm:`);
              continue;
            }

            if (parsed.intent === 'BALANCE') {
              await WhatsAppService.sendMessage(senderPhone, '🔄 Checking your wallet balance on-chain...');
              const resultMessage = await ChatbotService.processIncomingMessage(senderPhone, '/balance');
              await WhatsAppService.sendMessage(senderPhone, resultMessage);
              continue;
            }

            // Fallback Menu
            const reply = parsed.conversationalReply || "I'm here to help! What would you like to do today?";
            if (parsed.intent === 'CHAT') {
              await WhatsAppService.sendMessage(senderPhone, reply);
            } else {
              await sendWhatsAppMenu(senderPhone, 'main', user.role, reply);
            }
          }
        }
      }
    } catch (error) {
      console.error('[Webhook Processing Error]:', error);
    }
  }
);

export default router;
