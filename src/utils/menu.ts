/**
 * Single source of truth for Kasapp menus and help on WhatsApp and Telegram.
 *
 * WhatsApp list messages allow at most 10 rows in total, row titles of 24
 * characters and descriptions of 72, so the menu is hierarchical: a main list
 * plus Bills, Vouchers and More sub-lists. Every feature is reachable by
 * tapping, and every feature also has a plain-words alias so WhatsApp users
 * never need slash commands. Telegram keeps slash commands and inline buttons
 * for the same catalog.
 */

export interface MenuRow { id: string; title: string; description?: string }
export interface MenuSection { title: string; rows: MenuRow[] }

export type MenuAction =
  | { kind: 'command'; command: string }
  | { kind: 'submenu'; menu: 'main' | 'bills' | 'vouchers' | 'more' }
  | { kind: 'prompt'; text: string };

const row = (id: string, title: string, description?: string): MenuRow => ({ id, title, description });

export function whatsappMenu(menu: 'main' | 'bills' | 'vouchers' | 'more', role?: string): MenuSection[] {
  if (menu === 'bills') {
    return [{
      title: 'Bills and utilities',
      rows: [
        row('menu_airtime', '📱 Buy airtime', 'MTN, Airtel, Glo, 9mobile'),
        row('menu_data', '🌐 Buy data', 'Data plans for any network'),
        row('menu_electricity', '💡 Electricity', 'Prepaid and postpaid meters'),
        row('menu_tv', '📺 Cable TV', 'DStv, GOtv, StarTimes, Showmax'),
        row('menu_water', '🚰 Water bill', 'Pay your water account'),
        row('menu_subscriptions', '🔁 Subscriptions', 'Automatic recurring bills'),
        row('menu_main', '⬅️ Main menu'),
      ],
    }];
  }
  if (menu === 'vouchers') {
    return [{
      title: 'Vouchers',
      rows: [
        row('menu_redeem', '🎟️ Redeem voucher', 'Load a KASP voucher code'),
        row('menu_create_voucher', '✨ Create voucher', 'Turn KAS into a gift code'),
        row('menu_main', '⬅️ Main menu'),
      ],
    }];
  }
  if (menu === 'more') {
    return [{
      title: 'More features',
      rows: [
        row('menu_checklist', '🚀 My checklist', 'Finish setting up your wallet'),
        row('menu_referral', '🎁 Invite friends', 'Your referral code and invites'),
        role === 'merchant'
          ? row('menu_charge', '🏪 Request payment', 'Show a QR for the buyer')
          : row('menu_sales', '🏪 Merchant sales', 'For merchant accounts'),
        row('menu_settings', '⚙️ Settings', 'Account type and PIN'),
        row('menu_switch_role', role === 'merchant' ? '👤 Switch to user' : '🏪 Switch to merchant', 'Same wallet, balance and PIN'),
        row('menu_phrase', '🔑 Secret phrase', 'Back up your recovery words'),
        row('menu_link_telegram', '🔗 Link Telegram', 'Same wallet on Telegram'),
        row('menu_status', '🔎 Check status', 'Track a payment or request'),
        row('menu_main', '⬅️ Main menu'),
      ],
    }];
  }
  return [
    {
      title: 'Wallet',
      rows: [
        row('menu_wallet', '💰 Balance', 'See your KAS and address'),
        row('menu_send', '💸 Send KAS', 'Phone, address, .k or .kas name'),
        row('menu_deposit', '📥 Receive KAS', 'Your address and QR code'),
        row('menu_history', '🧾 History', 'Your last 10 transactions'),
        row('menu_recipients', '👥 Recent people', 'Send again in seconds'),
      ],
    },
    {
      title: 'Spend and more',
      rows: [
        row('menu_bills', '📱 Bills', 'Airtime, data, TV, electricity'),
        row('menu_vouchers', '🎟️ Vouchers', 'Redeem or create a voucher'),
        row('menu_more', '✨ More features', 'Checklist, invites, settings'),
        row('menu_help', '❓ Help', 'Everything Kasapp can do'),
        row('menu_support', '🆘 Support', 'Talk to a human'),
      ],
    },
  ];
}

/** What tapping a WhatsApp menu row does. */
export const WHATSAPP_MENU_ACTIONS: Record<string, MenuAction> = {
  menu_main: { kind: 'submenu', menu: 'main' },
  menu_bills: { kind: 'submenu', menu: 'bills' },
  menu_vouchers: { kind: 'submenu', menu: 'vouchers' },
  menu_more: { kind: 'submenu', menu: 'more' },
  menu_wallet: { kind: 'command', command: '/balance' },
  menu_send: { kind: 'command', command: '/help send' },
  menu_deposit: { kind: 'command', command: '/receive' },
  menu_history: { kind: 'command', command: '/history' },
  menu_recipients: { kind: 'command', command: '/recipients' },
  menu_help: { kind: 'command', command: '/help' },
  menu_support: { kind: 'command', command: '/support' },
  menu_checklist: { kind: 'command', command: '/checklist' },
  menu_referral: { kind: 'command', command: '/referral' },
  menu_sales: { kind: 'command', command: '/sales' },
  menu_charge: { kind: 'command', command: 'charge' },
  menu_settings: { kind: 'command', command: '/settings' },
  menu_switch_role: { kind: 'command', command: '/switchrole' },
  menu_phrase: { kind: 'command', command: '/export' },
  menu_link_telegram: { kind: 'command', command: '/linktelegram' },
  menu_subscriptions: { kind: 'command', command: 'subscriptions' },
  menu_status: { kind: 'prompt', text: '🔎 *Check status*\n\nSend *status* followed by your reference, for example:\n`status SUP-123456`\n\nIt works for support references, payment codes and transaction IDs.' },
  menu_redeem: { kind: 'prompt', text: '🎟️ *Redeem a voucher*\n\nSend the code like this:\n`redeem KASP-XXXX-XXXX-XXXX-XXXX`' },
  menu_create_voucher: { kind: 'prompt', text: '✨ *Create a voucher*\n\nSend the amount like this:\n`voucher 500`\n\nThat turns 500 KAS from your wallet into a gift code anyone can redeem.' },
  menu_airtime: { kind: 'prompt', text: '📱 *Buy airtime*\n\nSend it like this:\n`airtime MTN 08012345678 1000`\n\nNetwork, phone number, amount in naira.' },
  menu_data: { kind: 'prompt', text: '🌐 *Buy data*\n\nSend it like this:\n`data MTN 08012345678 1000`\n\nNetwork, phone number, amount in naira.' },
  menu_electricity: { kind: 'prompt', text: '💡 *Pay electricity*\n\nSend it like this:\n`electricity IKEDC 1234567890 5000`\n\nProvider, meter number, amount in naira.' },
  menu_tv: { kind: 'prompt', text: '📺 *Cable TV*\n\nSend it like this:\n`cable DSTV 1234567890 8500`\n\nProvider, smartcard number, amount in naira.' },
  menu_water: { kind: 'prompt', text: '🚰 *Water bill*\n\nSend it like this:\n`water LSWC 1234567890 3000`\n\nProvider, account number, amount in naira.' },
};

/**
 * Plain-words aliases. WhatsApp users type these; no slash needed.
 * Returns an internal command, a submenu name, or null.
 */
const ALIASES: Record<string, string> = {
  menu: '@main', help: '/help', commands: '/help', 'what can you do': '/help',
  balance: '/balance', bal: '/balance', 'check balance': '/balance', 'my balance': '/balance', wallet: '/balance',
  history: '/history', 'my history': '/history', transactions: '/history', 'my transactions': '/history', recent: '/history',
  receive: '/receive', deposit: '/receive', 'my address': '/receive', address: '/receive', 'receive kas': '/receive',
  recipients: '/recipients', 'recent people': '/recipients', 'recent recipients': '/recipients', people: '/recipients',
  checklist: '/checklist', 'my checklist': '/checklist', onboarding: '/checklist', 'get started': '/checklist',
  referral: '/referral', invite: '/referral', 'invite friends': '/referral', refer: '/referral',
  sales: '/sales', 'my sales': '/sales',
  support: '/support', 'help me': '/support', agent: '/support', 'talk to support': '/support',
  settings: '/settings', 'my settings': '/settings',
  'switch role': '/switchrole', 'become merchant': '/merchant', 'become user': '/user',
  'merchant mode': '/merchant', 'user mode': '/user',
  subscriptions: 'subscriptions', subscription: 'subscriptions', recurring: 'subscriptions', 'auto bills': 'subscriptions',
  bills: '@bills', 'pay bills': '@bills', utilities: '@bills',
  vouchers: '@vouchers', voucher: '@vouchers',
  'send kas': '/help send', send: '/help send', transfer: '/help send',
  'redeem voucher': '@redeem', 'create voucher': '@create_voucher',
  'link telegram': '/linktelegram', telegram: '/linktelegram',
  'secret phrase': '/export', backup: '/export', export: '/export', 'recovery phrase': '/export',
  'request payment': 'charge', charge: 'charge',
  status: '@status', 'check status': '@status',
  airtime: '@airtime', 'buy airtime': '@airtime',
  data: '@data', 'buy data': '@data',
  electricity: '@electricity', 'pay electricity': '@electricity',
  tv: '@tv', cable: '@tv', 'cable tv': '@tv',
  water: '@water', 'water bill': '@water',
};

export function naturalAlias(text: string): MenuAction | null {
  const key = text.trim().toLowerCase().replace(/[.!?]+$/, '');
  const hit = ALIASES[key];
  if (!hit) return null;
  if (hit === '@main') return { kind: 'submenu', menu: 'main' };
  if (hit === '@bills') return { kind: 'submenu', menu: 'bills' };
  if (hit === '@vouchers') return { kind: 'submenu', menu: 'vouchers' };
  if (hit.startsWith('@')) {
    const action = WHATSAPP_MENU_ACTIONS[`menu_${hit.slice(1)}`];
    return action || null;
  }
  return { kind: 'command', command: hit };
}

/** Help topics, organised, mobile readable. Plain words first. */
export function helpText(topic = 'main'): string {
  switch (topic) {
    case 'send':
      return `💸 *Send KAS*\n\nType:\n\`send 08012345678 150\`\n\`send kaspa:qq123... 150\`\n\`send alice.k 150\`\n\`send bob.alice.k 150\`\n\`send name.kas 150\`\n\nStandard limits: new accounts can send up to 2,500 KAS at a time and 5,000 KAS a day for the first 72 hours. After that, limits rise automatically to 10,000 KAS at a time and 25,000 KAS a day.\n\nNames resolve to an address you check before your PIN. Phone numbers work worldwide with country code. You confirm with your PIN before anything moves.\n\n👥 *Recent people* shows your last 5. Send again with:\n\`again 1 50\``;
    case 'bills':
      return `📱 *Bills*\n\nAirtime: \`airtime MTN 08012345678 1000\`\nData: \`data MTN 08012345678 1000\`\nElectricity: \`electricity IKEDC 1234567890 5000\`\nCable TV: \`cable DSTV 1234567890 8500\`\nWater: \`water LSWC 1234567890 3000\`\n\nAmounts are in naira. You see the KAS cost and confirm with your PIN first.\n\n🔁 Type *subscriptions* for automatic recurring bills.`;
    case 'redeem':
    case 'voucher':
    case 'vouchers':
      return `🎟️ *Vouchers*\n\nRedeem a code:\n\`redeem KASP-XXXX-XXXX-XXXX-XXXX\`\n\nCreate a gift voucher from your balance:\n\`voucher 500\`\n\nAnyone with the code can redeem it into their Kasapp wallet.`;
    case 'wallet':
      return `💰 *Your wallet*\n\n*balance* — balance and address\n*receive* — address and QR code for deposits\n*history* — last 10 transactions\n*recent people* — send again fast\n*my checklist* — finish setup\n\n🔒 Set or change PIN:\n\`setpin 4921\` (new) — on Telegram \`/setpin 4921\`\n\n🧊 Frozen for a security review? Deposits still arrive, sending pauses. Reply *support*.\n\n🔑 *secret phrase* — back up your recovery words (PIN required). Never share them.`;
    case 'merchant':
    case 'settings':
      return `🏪 *Merchant and settings*\n\n*settings* — your account type\n*switch role* — user or merchant, same wallet and PIN\n*become merchant* / *become user*\n\nMerchants:\n\`charge 5000\` — payment QR for a buyer\n*sales* — your sales history and totals\n\nBuyers pay by scanning the QR or sending the payment code.`;
    case 'more':
      return `✨ *More*\n\n*my checklist* — finish setup\n*invite friends* — referral code\n*support* — talk to a human\n\`status REF\` — track a payment or request\n*link telegram* — same wallet on Telegram\n*secret phrase* — recovery backup\n*settings* — account type and PIN`;
    default:
      return [
        '⚡ *Kasapp Help* ⚡',
        'Tap *menu* anytime, or just type the words below. No slash needed on WhatsApp.',
        '',
        '💰 *Wallet*',
        '*balance* · *receive* · *history*',
        '*recent people* · *my checklist*',
        '',
        '💸 *Send KAS*',
        '`send 08012345678 150`',
        'Phone, kaspa address, .k name (alice.k) or .kas name.',
        '',
        '📱 *Bills* — type *bills*',
        'Airtime, data, electricity, cable TV, water, subscriptions.',
        '',
        '🎟️ *Vouchers* — type *vouchers*',
        'Redeem a code or create a gift voucher.',
        '',
        '🏪 *Merchant*',
        '*settings* · *switch role* · `charge 5000` · *sales*',
        '',
        '✨ *More*',
        '*invite friends* · *support* · `status REF`',
        '*link telegram* · *secret phrase*',
        '',
        'More detail: *help send*, *help bills*, *help vouchers*, *help wallet*, *help merchant*',
        'On Telegram the same words work, plus slash commands like /balance and /history.',
      ].join('\n');
  }
}
