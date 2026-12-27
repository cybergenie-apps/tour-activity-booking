import Stripe from "stripe";
import { admin,integrationsMode,must } from "./database";
import { portalRecord } from "./intake";
import { numberValue,stringValue,type AppRecord,type BalanceConsent } from "./model";
import { messageContact,queueMessage } from "./messages";
import { entityFor,recordById } from "./records";
import { allowedPayments } from "./payment-rules";
import { AppError } from "./validation";

export function tourAutoEnabled() {
  const mode=integrationsMode();
  return mode==="demo" || mode==="live" && process.env.TOUR_AUTO_CHARGE_ENABLED==="true";
}
export function tourBalanceOffer(row:AppRecord):BalanceConsent|null {
  if (row.kind!=="reservation" || row.data.auto_balance_offer!==true || !tourAutoEnabled()) return null;
  const deposit = allowedPayments(entityFor(row.kind),row).find((rule) => rule.purpose==="deposit");
  const due = stringValue(row.data.balance_due_at);
  const amount = deposit ? row.amount_cents-numberValue(row.data.paid_cents)-deposit.amount : 0;
  return amount>0 && due ? {amount,due} : null;
}

export async function autoBalanceView(row:AppRecord) {
  if(row.kind!=="reservation")return undefined;
  const authority=must(await admin().from("app_tour_balance_authority").select("state").eq("reservation_id",row.id).maybeSingle());
  const offer=tourBalanceOffer(row);
  if(!authority&&!offer)return undefined;
  return {state:authority?.state??null,offer:!!offer,amount:offer?.amount??0,due:offer?.due??""};
}
export async function cancelAutoBalance(token:string) {
  const db=admin();
  const row=await portalRecord(db,token);
  must(await db.rpc("app_revoke_guest_balance",{p_record:row.id,p_authority:row.guest_authority}));
  return {status:"revoked"};
}

export async function attachTourBalanceAuthority(recordId:string,payment:string,session:Stripe.Checkout.Session,stripe:Stripe) {
  const intent=typeof session.payment_intent==="string"?session.payment_intent:session.payment_intent?.id;
  if(!intent)return;
  const db=admin();
  const auth=must(await db.from("app_tour_balance_authority").select("state").eq("reservation_id",recordId)
    .eq("deposit_id",payment).eq("state","awaiting_deposit").maybeSingle());
  if(!auth)return;
  const resolved=await stripe.paymentIntents.retrieve(intent);
  const customer=typeof resolved.customer==="string"?resolved.customer:resolved.customer?.id;
  const method=typeof resolved.payment_method==="string"?resolved.payment_method:resolved.payment_method?.id;
  if(resolved.status==="succeeded" && resolved.setup_future_usage==="off_session" && customer && method) {
    must(await db.from("app_tour_balance_authority").update({state:"ready",provider_customer:customer,provider_method:method})
      .eq("reservation_id",recordId).eq("deposit_id",payment).eq("state","awaiting_deposit"));
  }
}

type Claim={reservation_id:string;charge_id:string;amount:number;provider_customer:string;provider_method:string;
  provider_intent:string|null;first_attempt_at:string};

export async function processTourAutoBalances() {
  if(!tourAutoEnabled()) return {claimed:0};
  const db=admin();
  const jobs=(must(await db.rpc("app_claim_tour_auto_balances",{p_limit:5}))??[]) as Claim[];
  if(!jobs.length||integrationsMode()==="demo")return {claimed:jobs.length};
  const key=process.env.STRIPE_SECRET_KEY;
  if(!key || !key.startsWith("sk_") && !key.startsWith("rk_")) throw new AppError("Configure Stripe to process balance charges.",503);
  const stripe=new Stripe(key,{timeout:5000,maxNetworkRetries:0});
  async function runClaim(job:Claim) {
    async function finish(state:"fallback"|"review") {
      must(await db.rpc("app_finish_tour_balance",{p_reservation:job.reservation_id,p_payment:job.charge_id,p_state:state}));
      if(state!=="fallback")return;
      const row=await recordById(db,job.reservation_id);
      if(row.status!=="confirmed"||!row.starts_at||!row.customer_id)return;
      const contact=await messageContact(db,row);
      if(contact?.email)await queueMessage(row,{channel:"email",subject:"Please pay your remaining booking balance",
        body:"The scheduled charge could not be completed. Open your booking to pay the remaining balance.",
        link:true,expectedStart:row.starts_at,dedup:"tour-auto-fallback:"+job.charge_id,messageType:"automatic_fallback"});
    }
    if(!job.provider_intent&&Date.now()-Date.parse(job.first_attempt_at)>23*3600000) {await finish("review");return;}
    let intent:Stripe.PaymentIntent|undefined;
    try {
      intent=job.provider_intent?await stripe.paymentIntents.retrieve(job.provider_intent):
        await stripe.paymentIntents.create({amount:job.amount,currency:"usd",customer:job.provider_customer,
          payment_method:job.provider_method,off_session:true,confirm:true,error_on_requires_action:true,
          metadata:{payment_id:job.charge_id,record_id:job.reservation_id,automatic_balance:"true"},
        },{idempotencyKey:"tour-automatic-balance-"+job.charge_id});
    }catch(error) {
      if(error instanceof Stripe.errors.StripeCardError && error.payment_intent) intent=error.payment_intent;
      else return;
    }
    if(!intent)return;
    must(await db.from("app_payments").update({provider_intent:intent.id}).eq("id",job.charge_id).eq("status","open"));
    if(["requires_action","requires_payment_method","requires_confirmation"].includes(intent.status)) {
      const canceled=await stripe.paymentIntents.cancel(intent.id,{},{
        idempotencyKey:"cancel-tour-automatic-balance-"+job.charge_id,
      }).catch(()=>null);
      if(canceled?.status==="canceled")await finish("fallback");
    }else if(intent.status==="canceled")await finish("fallback");
  }
  const results=await Promise.allSettled(jobs.map(runClaim));
  return {claimed:jobs.length,errors:results.filter(result=>result.status==="rejected").length};
}
