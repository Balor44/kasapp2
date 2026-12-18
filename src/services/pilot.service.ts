import crypto from 'crypto';
import { AnalyticsEventModel } from '../models/AnalyticsEvent';
import { SupportTicketModel } from '../models/SupportTicket';
import { OperationModel } from '../models/Operation';
import { PaymentRequestModel } from '../models/PaymentRequest';
import { UserModel } from '../models/User';
import { formatKas, kasToSompi } from '../utils/sompi';
import { userBalanceSompi, formatBalance } from '../utils/balance';
import { getKASPriceInNaira, kasForNaira, NAIRA_MARGIN } from '../utils/price';
import { sendWhatsAppNotification } from './whatsapp.service';
import { sendTelegramMessage } from './telegram.service';
import { isDotkName, resolveDotkName } from './dotk.service';
import { KnsService } from './kns.service';

export const nairaFmt = (n:number)=>'₦'+Math.round(n).toLocaleString('en-NG');
export async function track(event:string,user?:any,meta:any={}){try{await AnalyticsEventModel.create({event,userId:user?String(user._id):undefined,phone:user?.phone,meta});}catch{}}
export async function notifyUser(user:any,text:string){
  let sent=false;
  try{if(user?.phone){await sendWhatsAppNotification(user.phone,text);sent=true;}}catch{}
  try{if(user?.telegramId){await sendTelegramMessage(Number(user.telegramId),text);sent=true;}}catch{}
  return sent;
}
export async function notifyAdmin(text:string){
  const admin=(process.env.ADMIN_WHATSAPP_NUMBERS||process.env.ADMIN_PHONE||'').split(',')[0].trim();
  if(admin)try{await sendWhatsAppNotification(admin,text);}catch{}
  const tg=(process.env.ADMIN_TELEGRAM_ID||'').trim();
  if(tg)try{await sendTelegramMessage(Number(tg),text);}catch{}
}
/** 2. Pre-PIN confirmation summary: recipient, KAS+naira, fee/margin, total, balance after. */
export async function confirmationSummary(user:any,command:string,opts:{resolvedAddress?:string;parentAddress?:string}={}):Promise<string>{
  const p=command.trim().split(/\s+/);const cmd=p[0].toLowerCase();let title='Confirm payment',to='',kas=0,feeKas=0,feeLabel='Kasapp fee',naira:number|null=null;
  try{
    let resolvedLine='';
    if(cmd==='/send'){to=p[1]||'';kas=Number(p[2]||0);title='Send KAS';
      if(isDotkName(to)||/\.kas$/i.test(to)){
        let resolved=opts.resolvedAddress;let parent=opts.parentAddress;
        if(!resolved){const r=isDotkName(to)?await resolveDotkName(to):null;resolved=r?.address||(await KnsService.resolveDomain(to))||undefined;parent=r?.parentAddress;}
        if(!resolved)return `❌ Could not resolve *${to}*. Nothing was sent. Check the name and try again.`;
        resolvedLine=`\n• Resolved address: \`${resolved}\``+(parent?`\n• Name owner: \`${parent}\``:'');
      }}
    else if(cmd==='/voucher'){to='Voucher (bearer code)';kas=Number(p[1]||0);title='Create voucher';}
    else if(['/airtime','/data','/electricity','/cable','/water'].includes(cmd)){
      title=cmd.slice(1);to=`${p[1]||''} ${p[2]||''}`.trim();naira=Number(p[3]||0);
      const rate=await getKASPriceInNaira();kas=kasForNaira(naira,rate);const spot=naira/rate;feeKas=kas-spot;feeLabel=`Service margin (${Math.round(NAIRA_MARGIN*100)}%, included)`;
      const bal=userBalanceSompi(user);const after=bal-kasToSompi(kas.toFixed(8));
      return `🧾 *Confirm ${title}*\n\n• To: *${to}*\n• Amount: *${nairaFmt(naira)}* (${kas.toFixed(4)} KAS)\n• ${feeLabel}: ${feeKas.toFixed(4)} KAS\n• Total debit: *${kas.toFixed(4)} KAS*\n• Balance after: *${formatKas(after>0n?after:0n)} KAS*\n\n🔐 Reply with your *Transaction PIN* to confirm, or *cancel*.`;
    } else return '🔐 Please reply with your *Transaction PIN* to confirm this payment (or type *cancel* to abort):';
    let rateLine='• Naira value: rate unavailable right now';
    try{const rate=await getKASPriceInNaira();naira=kas*rate;rateLine=`• Naira value: ~*${nairaFmt(naira)}*`;}catch{}
    const bal=userBalanceSompi(user);const after=bal-kasToSompi(String(kas));
    return `🧾 *Confirm: ${title}*\n\n• To: *${to}*${resolvedLine}\n• Amount: *${kas} KAS*\n${rateLine}\n• ${feeLabel}: *0 KAS* (network fee may apply on chain)\n• Total debit: *${kas} KAS*\n• Balance after: *${formatKas(after>0n?after:0n)} KAS*\n\n🔐 Reply with your *Transaction PIN* to confirm, or *cancel*.`;
  }catch{return '🔐 Please reply with your *Transaction PIN* to confirm this payment (or type *cancel* to abort):';}
}
/** 1. History from operations + merchant payment requests. */
export function formatHistory(items:any[]):string{
  if(!items.length)return '🧾 *History*\n\nNo transactions yet. Send KAS, pay a bill or redeem a voucher and it will show here.';
  return '🧾 *Recent transactions*\n\n'+items.slice(0,10).map((i,idx)=>`${idx+1}. ${i.label} — *${i.amount}*\n   ${i.status}${i.txid?` · TXID \`${String(i.txid).slice(0,12)}…\``:''} · ${new Date(i.at).toLocaleDateString('en-NG')}`).join('\n')+'\n\nCheck one: */status [reference]*';
}
export async function historyFor(user:any){
  const ops:any[]=await OperationModel.find({'params.refundUserId':String(user._id)}).sort({createdAt:-1}).limit(10).lean();
  const prs:any[]=await PaymentRequestModel.find({$or:[{merchantId:user._id},{buyerId:user._id}]}).sort({createdAt:-1}).limit(10).lean();
  const items=[
    ...ops.map(o=>({label:o.kind==='BILL'?`Bill ${o.params?.kind||''}`:(o.params?.recipientLabel?`Sent to ${o.params.recipientLabel}`:'Sent KAS'),amount:`${formatKas(BigInt(o.params?.amountSompi||'0'))} KAS`,status:o.state,txid:o.txids?.[o.txids.length-1],at:o.createdAt})),
    ...prs.map(r=>({label:String(r.merchantId)===String(user._id)?'Merchant sale':'Merchant payment',amount:`${formatKas(BigInt(r.amountSompi))} KAS (${nairaFmt(r.amountNaira)})`,status:r.status,txid:r.txid,at:r.paidAt||r.createdAt})),
  ].sort((a,b)=>Number(b.at)-Number(a.at));
  return formatHistory(items);
}
/** 6. Recent recipients from send operations. */
export function extractRecipients(ops:any[],limit=5):string[]{const seen:string[]=[];for(const o of ops){const r=o.params?.recipientLabel||o.params?.toAddress;if(r&&!seen.includes(r))seen.push(r);if(seen.length>=limit)break;}return seen;}
export async function recentRecipients(user:any):Promise<string[]>{
  const ops:any[]=await OperationModel.find({'params.refundUserId':String(user._id),kind:'PAYOUT'}).sort({createdAt:-1}).limit(30).lean();
  return extractRecipients(ops);
}
/** 7. Onboarding checklist. */
export function onboardingChecklist(user:any):string{
  const pin=!!user.pin, funded=userBalanceSompi(user)>0n||!!user.firstFundedAt, tx=!!user.firstTxAt;
  const step=(done:boolean,label:string,next:string)=>`${done?'✅':'⬜'} ${label}${done?'':`\n   ${next}`}`;
  return `🚀 *Getting started*\n\n${step(pin,'Set your transaction PIN','Send */setpin 4921* (choose your own 4-6 digits). No money can leave until this is done.')}\n${step(funded,'Fund your wallet','Send */receive* for your address and QR, or redeem a voucher.')}\n${step(tx,'Make your first transaction','Try *send [phone] [amount]* or buy airtime.')}\n\n${pin&&funded&&tx?'🎉 All done. Type *help* anytime.':'Type */checklist* anytime to see progress.'}`;
}
/** 9. Referral: code, env-capped reward, default OFF (0). */
export function referralConfig(env=process.env){return{rewardKas:Math.max(0,Number(env.REFERRAL_REWARD_KAS||0)),capKas:Math.max(0,Number(env.REFERRAL_REWARD_CAP_KAS||0)),maxPerReferrer:Math.max(0,Number(env.REFERRAL_MAX_PER_REFERRER||0))};}
export function makeReferralCode(){return 'KAS-'+crypto.randomBytes(3).toString('hex').toUpperCase();}
export async function ensureReferralCode(user:any){if(user.referralCode)return user.referralCode;for(let i=0;i<5;i++){const code=makeReferralCode();try{await UserModel.updateOne({_id:user._id,referralCode:{$exists:false}},{$set:{referralCode:code}});const f:any=await UserModel.findById(user._id);if(f?.referralCode)return f.referralCode;}catch{}}return user.referralCode;}
export async function claimReferral(user:any,code:string):Promise<string>{
  code=code.trim().toUpperCase();if(user.referredBy)return 'You already joined with a referral code.';
  if(user.firstTxAt)return 'Referral codes can only be added before your first transaction.';
  const ref:any=await UserModel.findOne({referralCode:code});if(!ref)return 'That referral code was not found.';
  if(String(ref._id)===String(user._id))return 'You cannot refer yourself.';
  await UserModel.updateOne({_id:user._id,referredBy:{$exists:false}},{$set:{referredBy:String(ref._id),referredAt:new Date()}});
  await track('referral_claimed',user,{referrer:String(ref._id)});
  const cfg=referralConfig();
  return cfg.rewardKas>0?`🎉 Referral added. Your referrer earns ${cfg.rewardKas} KAS after your first transaction.`:'🎉 Referral added. Thank you for joining through a friend.';
}
/** Called after a user's first completed money transaction. Credits only within env caps; default 0 = no payout. */
export async function maybePayReferral(user:any){
  const cfg=referralConfig();if(!user.referredBy||user.referralRewardPaidAt)return;
  await UserModel.updateOne({_id:user._id},{$set:{referralRewardPaidAt:new Date()}});
  if(cfg.rewardKas<=0||cfg.capKas<=0)return;
  const paidAgg:any[]=await UserModel.aggregate([{$group:{_id:null,total:{$sum:'$referralRewardsPaidKas'}}}]);
  if((paidAgg[0]?.total||0)+cfg.rewardKas>cfg.capKas)return;
  const ref:any=await UserModel.findById(user.referredBy);if(!ref)return;
  if(cfg.maxPerReferrer>0&&(ref.referralCount||0)>=cfg.maxPerReferrer)return;
  const {ledger}=await import('./ledger.mongo');
  await ledger.credit(String(ref._id),kasToSompi(String(cfg.rewardKas)),`referral:${user._id}`);
  await UserModel.updateOne({_id:ref._id},{$inc:{referralRewardsPaidKas:cfg.rewardKas,referralCount:1}});
  await track('referral_reward_paid',ref,{amountKas:cfg.rewardKas,from:String(user._id)});
  await notifyUser(ref,`🎉 *Referral reward*\n\nYou earned *${cfg.rewardKas} KAS*. Balance: *${formatBalance(await UserModel.findById(ref._id)||ref)} KAS*`);
}
export async function markFirstTx(user:any){if(!user.firstTxAt){await UserModel.updateOne({_id:user._id},{$set:{firstTxAt:new Date()}});await track('first_transaction',user);user.firstTxAt=new Date();}await maybePayReferral(user);}
/** 4. Support + status. */
export async function createSupportTicket(user:any,message:string){
  const ref='SUP-'+crypto.randomBytes(3).toString('hex').toUpperCase();
  await SupportTicketModel.create({ref,userId:String(user._id),phone:user.phone,message:message.slice(0,1000)});
  await track('support_ticket',user,{ref});
  await notifyAdmin(`🆘 *Kasapp support ${ref}*\nFrom: ${user.phone}\n\n${message.slice(0,500)}`);
  return ref;
}
export async function statusLookup(user:any,ref:string):Promise<string>{
  ref=ref.trim();if(!ref)return 'Usage: */status [reference]*\nUse a payment code, TXID, operation reference or support reference from */history*.';
  const ticket:any=await SupportTicketModel.findOne({ref:ref.toUpperCase(),phone:user.phone});
  if(ticket)return `🆘 *Support ${ticket.ref}*\nStatus: *${ticket.status}*\nOpened: ${new Date(ticket.createdAt).toLocaleString('en-NG')}`;
  const pr:any=await PaymentRequestModel.findOne({$and:[{$or:[{code:ref.toUpperCase()},{txid:ref}]},{$or:[{merchantId:user._id},{buyerId:user._id}]}]});
  if(pr)return `💳 *Payment ${pr.code}*\nStatus: *${pr.status}*\nAmount: *${formatKas(BigInt(pr.amountSompi))} KAS* (${nairaFmt(pr.amountNaira)})${pr.txid?`\nTXID: \`${pr.txid}\``:''}`;
  const op:any=await OperationModel.findOne({$and:[{$or:[{key:ref},{providerRef:ref},{txids:ref}]},{'params.refundUserId':String(user._id)}]});
  if(op)return `🧾 *Transaction*\nStatus: *${op.state}*\nAmount: *${formatKas(BigInt(op.params?.amountSompi||'0'))} KAS*${op.txids?.length?`\nTXID: \`${op.txids[op.txids.length-1]}\``:''}${op.lastError?`\nNote: ${op.lastError}`:''}`;
  return 'I could not find that reference on your account. Check */history* for recent transactions.';
}
/** 8. Merchant sales. */
export function formatSales(rows:any[]):string{
  const paid=rows.filter(r=>r.status==='PAID');
  const totalKas=paid.reduce((s,r)=>s+BigInt(r.amountSompi),0n);const totalNaira=paid.reduce((s,r)=>s+r.amountNaira,0);
  if(!rows.length)return '🏪 *Sales*\n\nNo sales yet. Send *charge 5000* to request ₦5,000 from a buyer.';
  return `🏪 *Merchant sales*\n\nPaid sales: *${paid.length}*\nTotal: *${formatKas(totalKas)} KAS* (${nairaFmt(totalNaira)})\n\n`+rows.slice(0,10).map(r=>`• ${nairaFmt(r.amountNaira)} · ${r.status} · ${r.code} · ${new Date(r.paidAt||r.createdAt).toLocaleDateString('en-NG')}`).join('\n');
}
export async function merchantSales(user:any){const rows:any[]=await PaymentRequestModel.find({merchantId:user._id}).sort({createdAt:-1}).limit(50).lean();return formatSales(rows);}
/** 10. Pilot analytics funnel + 5. digest data. */
export function funnelText(c:Record<string,number>):string{
  const pct=(a:number,b:number)=>b?Math.round(a/b*100):0;
  return `📈 *Pilot funnel*\n\nSignups: *${c.signups||0}*\nPIN set: *${c.pinSet||0}* (${pct(c.pinSet||0,c.signups||0)}%)\nFunded: *${c.funded||0}* (${pct(c.funded||0,c.signups||0)}%)\nFirst transaction: *${c.firstTx||0}* (${pct(c.firstTx||0,c.signups||0)}%)\nWeekly active: *${c.weeklyActive||0}*\nMerchants: *${c.merchants||0}*\nReferrals claimed: *${c.referrals||0}*\nSupport tickets open: *${c.openTickets||0}*`;
}
export async function funnelCounts(){
  const week=new Date(Date.now()-7*864e5);
  const [signups,pinSet,funded,firstTx,weeklyActive,merchants,referrals,openTickets]=await Promise.all([
    UserModel.countDocuments(),UserModel.countDocuments({pin:{$exists:true,$ne:null}}),
    UserModel.countDocuments({$or:[{balanceSompi:{$nin:['0',null]}},{firstFundedAt:{$exists:true}}]}),
    UserModel.countDocuments({firstTxAt:{$exists:true}}),UserModel.countDocuments({lastActiveAt:{$gte:week}}),
    UserModel.countDocuments({role:'merchant'}),UserModel.countDocuments({referredBy:{$exists:true}}),
    SupportTicketModel.countDocuments({status:'OPEN'})]);
  return{signups,pinSet,funded,firstTx,weeklyActive,merchants,referrals,openTickets};
}
export async function digestText(){
  const since=Date.now()-864e5;
  const [f,ops,failed,stuck,users]=await Promise.all([funnelCounts(),
    OperationModel.countDocuments({createdAt:{$gte:since}}),
    OperationModel.countDocuments({createdAt:{$gte:since},state:'FAILED'}),
    OperationModel.countDocuments({state:{$nin:['CONFIRMED','FAILED','DELIVERED']},createdAt:{$lt:Date.now()-3600e3}}),
    UserModel.find({}).select('balanceSompi balance')]);
  const tvl=users.reduce((s:any,u:any)=>s+userBalanceSompi(u),0n);
  let operator='not configured';const opAddr=(process.env.OPERATOR_WALLET_ADDRESS||'').trim();
  if(opAddr){try{const {KaspaService}=await import('../wallet/kaspa.service');operator=`${formatKas(await KaspaService.getBalanceSompi(opAddr))} KAS`;}catch{operator='unreachable';}}
  const { probeDigestText } = await import('./probe.service');
  return `🌅 *Kasapp daily digest*\n\n${funnelText(f)}\n\nLast 24h operations: *${ops}* (failed ${failed})\nStuck over 1h: *${stuck}*\nUser balances total: *${formatKas(tvl)} KAS*\nOperator float: *${operator}*\n\n${await probeDigestText()}`;
}
export function depositMessage(amountSompi:bigint,balanceText:string){return `🎉 *Deposit received*\n\n• Amount: *+${formatKas(amountSompi)} KAS*\n• New balance: *${balanceText} KAS*\n\nType */history* to see it.`;}
