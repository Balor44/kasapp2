import { test } from 'node:test';
import assert from 'node:assert';
import { confirmationSummary, formatHistory, extractRecipients, onboardingChecklist, referralConfig, makeReferralCode, formatSales, funnelText, depositMessage } from '../services/pilot.service';
import { isMoneyCommand } from '../utils/security';
import { callbackToCommand, isFinancialCommand } from '../utils/telegram';

const user:any={phone:'+2348000000000',balanceSompi:'100000000000',pin:'x'}; // 1000 KAS
test('1 history formats and empty state',()=>{
  assert.match(formatHistory([]),/No transactions/);
  assert.match(formatHistory([{label:'Sent to +234',amount:'10 KAS',status:'CONFIRMED',txid:'abcdef123456789',at:Date.now()}]),/Sent to/);
});
test('2 pre-PIN summary send shows fee total balance after',async()=>{
  const s=await confirmationSummary(user,'/send +2348012345678 100');
  assert.match(s,/Confirm: Send KAS/);assert.match(s,/Total debit: \*100 KAS\*/);assert.match(s,/Balance after: \*900.0000 KAS\*/);assert.match(s,/Transaction PIN/);
});
test('3 deposit message + receive callback',()=>{
  assert.match(depositMessage(500000000n,'15'),/\+5\.0000 KAS/);assert.equal(callbackToCommand('menu:receive'),'/receive');assert.equal(callbackToCommand('menu:history'),'/history');
});
test('4 support/status commands are not money commands',()=>{assert.equal(isMoneyCommand('/support'),false);assert.equal(isMoneyCommand('/status SUP-ABC'),false);});
test('5/10 funnel and digest inputs format',()=>{const t=funnelText({signups:300,pinSet:240,funded:150,firstTx:90,weeklyActive:80,merchants:20,referrals:10,openTickets:2});assert.match(t,/Signups: \*300\*/);assert.match(t,/80%/);});
test('6 recent recipients dedupes and caps',()=>{
  const ops=[{params:{recipientLabel:'a'}},{params:{recipientLabel:'a'}},{params:{recipientLabel:'b'}},{params:{toAddress:'kaspa:x'}}];
  assert.deepEqual(extractRecipients(ops),['a','b','kaspa:x']);assert.equal(isMoneyCommand('/again 1 50'),true);assert.equal(isFinancialCommand('/again 1 50'),true);
});
test('7 onboarding checklist states + no PIN warning',()=>{
  assert.match(onboardingChecklist({balanceSompi:'0'}),/No money can leave/);
  assert.match(onboardingChecklist({pin:'x',balanceSompi:'1',firstTxAt:new Date()}),/All done/);
});
test('8 merchant sales totals paid only',()=>{
  const t=formatSales([{status:'PAID',amountSompi:'1000000000',amountNaira:5000,code:'A',createdAt:new Date()},{status:'PENDING',amountSompi:'2000000000',amountNaira:9000,code:'B',createdAt:new Date()}]);
  assert.match(t,/Paid sales: \*1\*/);assert.match(t,/10\.0000 KAS/);
});
test('9 referral default off and code shape',()=>{
  assert.deepEqual(referralConfig({} as any),{rewardKas:0,capKas:0,maxPerReferrer:0});
  assert.match(makeReferralCode(),/^KAS-[A-F0-9]{6}$/);
  assert.equal(referralConfig({REFERRAL_REWARD_KAS:'5',REFERRAL_REWARD_CAP_KAS:'500',REFERRAL_MAX_PER_REFERRER:'20'} as any).rewardKas,5);
});
