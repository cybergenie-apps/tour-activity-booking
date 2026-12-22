import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { createClient } from "@supabase/supabase-js";
import { admin, first, integrationsMode, must, publicConfig } from "../lib/database";
import { getPublicTrip,listPublicTrips } from "../lib/tour-discovery";
import { publicCatalog } from "../lib/public-catalog";
import { definition } from "../lib/definition";
import { processTourWaitlist } from "../lib/tour-guest";
import { queueUpcomingTourReminders } from "../lib/tour-reminders";
import { createPortalLink, newToken, tokenHash, portalAction, portalRecord, submitIntake } from "../lib/intake";
import { processMessages, queueMessage } from "../lib/messages";
import { guestContact } from "../lib/guest-contact";
import { assertReader,prepareRecord,recordById,writePrepared } from "../lib/records";
import { intakeSchema,parse } from "../lib/validation";
import type { AppRecord, Charge } from "../lib/model";

loadEnvFile(".env.local");
assert.equal(integrationsMode(),"demo","Tests require a loopback database with synthetic data.");
const fixture = JSON.parse(readFileSync("artifacts/demo.json","utf8")) as {
  ids:Record<string,string>;ownerEmail:string;guestEmail:string;scopedEmail:string;managerEmail:string;manager:string;password:string;
  unusedAt:string;unusedEnd:string;
};
const db = admin();
const url = publicConfig();
const newClient = () => createClient(url.url,url.key,{auth:{persistSession:false,autoRefreshToken:false}});
const guest = newClient();
const staff = newClient();
const manager = newClient();
const anon = newClient();
const auth = await guest.auth.signInWithPassword({email:fixture.guestEmail,password:fixture.password});
assert.equal(auth.error,null,"A synthetic customer can use Supabase Auth.");
assert.equal((await staff.auth.signInWithPassword({email:fixture.scopedEmail,password:fixture.password})).error,null);
assert.equal((await manager.auth.signInWithPassword({email:fixture.managerEmail,password:fixture.password})).error,null);
assert.deepEqual(must(await guest.from("app_records").select("id")),[],"Customers use the filtered API, not raw sensitive records.");
assert.deepEqual(must(await staff.from("app_records").select("id").eq("id",fixture.ids.remote)),[]);
assert.deepEqual(must(await manager.from("app_records").select("id").eq("id",fixture.ids.remote)),[]);
assert.deepEqual(must(await manager.from("app_records").select("id").eq("id",fixture.ids.site)),[{id:fixture.ids.site}]);
assert.deepEqual(must(await manager.from("app_records").select("id").eq("id",fixture.ids.primary)),[{id:fixture.ids.primary}]);
if(definition.slug==="tour-booking") {
  assert.deepEqual(must(await manager.from("app_records").select("id").eq("id",fixture.ids.remoteBooking)),[]);
  const deniedKey=randomUUID();
  const denied=await db.rpc("app_record_offline_payment",{p_actor:fixture.manager,p_record:fixture.ids.remoteBooking,
    p_key:deniedKey,p_amount:100,p_tender:"cash",p_note:"Synthetic test",p_received:new Date().toISOString(),p_purpose:"booking",p_target:"confirmed"});
  assert.ok(denied.error,"A manager needs authority over the booking location to post a receipt.");
  assert.deepEqual(must(await db.from("app_payments").select("id").eq("id",deniedKey)),[]);
}
assert.ok((await anon.from("app_records").select("id")).error,"Anonymous callers cannot read application records.");
const unauthorized = await guest.rpc("app_save_record",{p_actor:null,p_row:{id:randomUUID(),kind:"job",title:"Guest write",status:"new"}});
assert.ok(unauthorized.error,"Authenticated customers cannot directly invoke privileged mutation.");
console.log("✓ Migrations, authentication, row access, and restricted RPCs");

if(definition.slug==="tour-booking") {
  const email="contact-"+randomUUID()+"@example.test";
  const initial=parse(intakeSchema,{requestId:randomUUID(),mode:"enquiry",offer:fixture.ids.activity,
    name:"First guest",email,phone:"+14155550131",smsConsent:true,data:{question:"First trip question"}});
  const firstRequest=await submitIntake(initial);
  const retry=await submitIntake(initial);
  assert.equal(retry.id,firstRequest.id);
  assert.equal(retry.portal,firstRequest.portal);
  const secondRequest=await submitIntake({...initial,requestId:randomUUID(),name:"Second guest",phone:"+14155550132",smsConsent:false});
  const rows=await Promise.all([recordById(db,firstRequest.id),recordById(db,secondRequest.id)]);
  const contacts=rows.map(row=>row.customer_id!);
  try {
    assert.notEqual(contacts[0],contacts[1],"Separate requests must retain their own contact details.");
    await queueMessage(rows[0],{channel:"sms",subject:"Demo",body:"First update",link:true});
    await assert.rejects(()=>queueMessage(rows[1],{channel:"sms",subject:"Demo",body:"Second update",link:true}),/opt-in/);
    const messages=must(await db.from("app_messages").select("record_id,recipient").in("record_id",rows.map(row=>row.id)))??[];
    assert.deepEqual(messages,[{record_id:rows[0].id,recipient:initial.phone}]);
    const legacy={...rows[0],data:{}};
    assert.equal(await guestContact(db,legacy),null,"Legacy contacts require explicit verification.");
    const account=must(await db.from("app_profiles").select("*").eq("customer_id",fixture.ids.member).single());
    const linked=await submitIntake({...initial,requestId:randomUUID(),name:"Returning guest",email:fixture.guestEmail},account);
    const linkedRow=await recordById(db,linked.id);
    rows.push(linkedRow);
    assert.equal(linkedRow.customer_id,fixture.ids.member);
    const legacyId=randomUUID(),replacement=randomUUID();
    must(await db.from("app_records").insert({id:replacement,kind:"customer",status:"active",title:"Verified replacement guest",data:{email:"replacement@example.test",phone:"+14155550139",sms_consent:true,contact_verified:true}}));
    must(await db.from("app_records").insert({id:legacyId,kind:"enquiry",status:"new",title:"Legacy request",customer_id:fixture.ids.member,
      parent_id:fixture.ids.activity,data:{legacy_guest_review:true,customer:fixture.ids.member,activity:fixture.ids.activity,question:"Test"}}));
    try {
      const legacyRow=await recordById(db,legacyId);
      assert.throws(()=>assertReader(account,legacyRow),/could not be found/);
      assert.equal(await guestContact(db,legacyRow),null);
      const operator=first(must(await db.from("app_profiles").select("*").eq("role","owner").single()));
      const legacyLink=await createPortalLink(operator,legacyId);
      const reviewed=await writePrepared(db,await prepareRecord(db,{kind:legacyRow.kind,title:legacyRow.title,version:legacyRow.version,
        data:{reconcile_guest_contact:true}},legacyRow,operator),operator);
      assert.doesNotThrow(()=>assertReader(account,reviewed));
      await assert.rejects(()=>portalRecord(db,legacyLink.url.split("/").pop()!),/expired/);
      assert.equal((await guestContact(db,reviewed))?.email,fixture.guestEmail);
      const transferred=await writePrepared(db,await prepareRecord(db,{kind:reviewed.kind,title:reviewed.title,version:reviewed.version,
        data:{customer:replacement,reconcile_guest_contact:true,reconcile_sms_consent:false}},reviewed,operator),operator);
      assert.equal(transferred.customer_id,replacement);
      assert.equal((await guestContact(db,transferred))?.smsConsent,false);
    } finally {
      must(await db.from("app_records").delete().eq("id",legacyId));
      must(await db.from("app_records").delete().eq("id",replacement));
    }

    const unverified=await submitIntake({...initial,requestId:randomUUID(),email:fixture.guestEmail,smsConsent:false});
    const unverifiedRow=await recordById(db,unverified.id);
    rows.push(unverifiedRow);
    contacts.push(unverifiedRow.customer_id!);
    assert.notEqual(unverifiedRow.customer_id,fixture.ids.member);
  } finally {
    const ids=rows.map(row=>row.id);
    must(await db.from("app_messages").delete().in("record_id",ids));
    must(await db.from("app_portal_links").delete().in("record_id",ids));
    must(await db.from("app_records").delete().in("id",ids));
    must(await db.from("app_records").delete().in("id",contacts));
  }
  console.log("✓ Distinct guest requests and contact consent remain independent");
}

if(definition.slug==="tour-booking") {
  const request=await submitIntake(parse(intakeSchema,{requestId:randomUUID(),mode:"enquiry",offer:fixture.ids.activity,
    name:"Synthetic guest",email:"transfer-"+randomUUID()+"@example.test",data:{question:"Trip question"}}));
  const initial=await recordById(db,request.id);
  const oldToken=request.portal.split("/").pop()!;
  const operator=must(await db.from("app_profiles").select("*").eq("role","owner").single());
  try {
    assert.equal((await portalRecord(db,oldToken)).id,initial.id);
    const legacy=newToken();
    must(await db.from("app_portal_links").insert({token_hash:tokenHash(legacy),record_id:initial.id,expires_at:new Date(Date.now()+86400000).toISOString()}));
    await assert.rejects(()=>portalRecord(db,legacy),/expired/);
    await queueMessage(initial,{channel:"email",subject:"Synthetic update",body:"Example",link:true});
    must(await db.from("app_records").update({customer_id:fixture.ids.member}).eq("id",initial.id));
    await assert.rejects(()=>portalRecord(db,oldToken),/expired/);
    await assert.rejects(()=>portalAction(oldToken,"message","Synthetic old message"),/expired/);
    await processMessages();
    const jobs=must(await db.from("app_messages").select("status").eq("record_id",initial.id))??[];
    assert.deepEqual(jobs,[{status:"suppressed"}]);
    const share=await createPortalLink(operator,initial.id);
    const revoked=await db.rpc("app_save_guest_message",{p_record:initial.id,p_revision:1,p_text:"Stale authority"});
    assert.ok(revoked.error);
    assert.equal((await portalRecord(db,share.url.split("/").pop()!)).customer_id,fixture.ids.member);
    must(await db.from("app_records").update({customer_id:initial.customer_id}).eq("id",initial.id));
    await assert.rejects(()=>portalRecord(db,oldToken),/expired/);
    await assert.rejects(()=>portalRecord(db,share.url.split("/").pop()!),/expired/);
  } finally {
    must(await db.from("app_messages").delete().eq("record_id",initial.id));
    must(await db.from("app_portal_links").delete().eq("record_id",initial.id));
    must(await db.from("app_records").delete().eq("id",initial.id));
    must(await db.from("app_records").delete().eq("id",initial.customer_id));
  }
  console.log("✓ Reassignment invalidates earlier guest links and queued delivery");
}

if (definition.slug === "tour-booking") {
  const activity=randomUUID(), templateA=randomUUID(), templateGlobal=randomUUID();
  const departures=[randomUUID(),randomUUID()], bookings=[randomUUID(),randomUUID()];
  const sites=[fixture.ids.site,fixture.ids.remote];
  await db.from("app_records").insert({id:activity,kind:"activity",title:"Shared test activity",status:"active",data:{send_booking_notices:true}}).then(must);
  try {
    must(await db.from("app_records").insert([
      {id:templateA,kind:"tour_template",title:"Location notice",status:"published",location_id:sites[0],data:{activity,purpose:"Confirmation",subject:"Local confirmation",body:"Local notice"}},
      {id:templateGlobal,kind:"tour_template",title:"Global notice",status:"published",data:{activity,purpose:"Confirmation",subject:"Global confirmation",body:"Global notice"}},
      ...departures.map((id,index)=>({id,kind:"departure",title:"Shared test departure",status:"open",location_id:sites[index],data:{activity},starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd})),
    ]));
    must(await db.from("app_records").insert(bookings.map((id,index)=>({id,kind:"reservation",title:"Shared test booking",status:"confirmed",
      location_id:sites[index],customer_id:fixture.ids.member,parent_id:departures[index],starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd}))));
    await queueUpcomingTourReminders();
    const notices=must(await db.from("app_messages").select("record_id,subject").in("record_id",bookings)) ?? [];
    assert.equal(notices.find(row=>row.record_id===bookings[0])?.subject,"Local confirmation");
    assert.equal(notices.find(row=>row.record_id===bookings[1])?.subject,"Global confirmation");
  } finally {
    must(await db.from("app_messages").delete().in("record_id",bookings));
    must(await db.from("app_portal_links").delete().in("record_id",bookings));
    must(await db.from("app_records").delete().in("id",bookings));
    must(await db.from("app_records").delete().in("id",[...departures,templateA,templateGlobal,activity]));
  }
  console.log("✓ Reminder templates follow the booking location and global fallback");
}

{
  const phone = "+14155550116";
  const initialStop = "2026-11-27T10:00:00Z";
  const event = (active:boolean, occurredAt:string|null) => ({
    p_phone:phone, p_message_sid:"SM"+randomUUID().replaceAll("-",""), p_active:active, p_occurred_at:occurredAt,
  });
  const start = event(false,"2026-11-27T10:01:00Z");
  const olderStop = event(true,initialStop);
  const sameSecondStop = event(true,start.p_occurred_at);
  const sameSecondStart = event(false,start.p_occurred_at);
  const verifiedStart = event(false,"2026-11-27T10:02:00Z");
  const unverifiedStart = event(false,null);
  const unverifiedStop = event(true,null);
  const apply = async (value: ReturnType<typeof event>) => must(await db.rpc("app_apply_twilio_sms_consent",value));
  const active = async () => first(must(await db.from("app_sms_opt_out").select("active").eq("phone",phone).single())).active;
  try {
    must(await db.from("app_sms_opt_out").insert({phone,recorded_at:initialStop}));
    assert.equal(await active(),true,"Existing opt-outs are active.");
    assert.ok((await guest.rpc("app_apply_twilio_sms_consent",start)).error);
    assert.ok((await db.rpc("app_apply_twilio_sms_consent",unverifiedStart)).error);
    await apply(start);
    assert.equal(await active(),false,"A newer verified START lifts the Twilio block.");
    await apply(olderStop);
    assert.equal(await active(),false,"An older STOP cannot clear newer re-consent.");
    await Promise.all([apply(sameSecondStop),apply(sameSecondStart)]);
    assert.equal(await active(),true,"STOP wins a tie between events in the same second.");
    await apply(start);
    assert.equal(await active(),true,"Retrying the same START cannot undo a later STOP.");
    await apply(verifiedStart);
    await apply(sameSecondStop);
    assert.equal(await active(),false,"Retrying the same STOP preserves newer re-consent.");
    await apply(unverifiedStop);
    assert.equal(await active(),true,"STOP still blocks texts when Twilio message lookup is unavailable.");
  } finally {
    must(await db.from("app_sms_opt_out").delete().eq("phone",phone));
    must(await db.from("app_provider_events").delete().eq("provider","twilio_sms_consent")
      .in("id",[start,olderStop,sameSecondStop,sameSecondStart,verifiedStart,unverifiedStart,unverifiedStop].map(({p_message_sid}) => p_message_sid)));
  }
  console.log("✓ Twilio consent ordering, duplicate events, and access checks");
}

if(definition.slug==="tour-booking") {
  const owner=first(must(await db.from("app_profiles").select("id").eq("role","owner").single())).id;
  const departure=randomUUID(),resource=randomUUID(),alternative=randomUUID(),activity=randomUUID(),booking=randomUUID(),race=randomUUID(),receipt=randomUUID();
  const due=new Date(Date.now()-60000).toISOString();
  const hold=new Date(Date.now()+1800000).toISOString();
  const record={id:booking,kind:"reservation",title:"Consent test",status:"pending",version:0,customer_id:fixture.ids.member,
    parent_id:departure,starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,hold_until:hold,amount_cents:10000,
    data:{quantity:1,booking_deposit:3000,auto_balance_offer:true,balance_due_at:due}};
  const write=(row:Record<string,unknown>,resources:string[]=[departure,resource])=>db.rpc("app_save_record",
    {p_actor:null,p_row:row,p_resources:resources,p_quantity:1});
  try {
    must(await db.from("app_records").insert([
      {id:activity,kind:"activity",title:"Consent trip",status:"active",data:{auto_charge_balance:true}},
      {id:resource,kind:"resource",title:"Shared resource",status:"active",data:{capacity:10}},
      {id:alternative,kind:"resource",title:"Updated resource",status:"active",data:{capacity:10}},
      {id:departure,kind:"departure",title:"Consent departure",status:"open",starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,
        data:{activity,capacity:10,resources:[resource]}}
    ]));
    must(await write(record));
    const partial=first(must(await db.rpc("app_record_offline_payment",{p_actor:owner,p_record:booking,p_key:receipt,p_amount:1000,
      p_tender:"cash",p_note:"Partial deposit",p_received:new Date().toISOString(),p_purpose:"deposit",p_target:"confirmed"})) as AppRecord|AppRecord[]);
    const checkout={p_record:booking,p_version:partial.version,p_purpose:"deposit",p_amount:2000,p_period:null,
      p_target:"confirmed",p_save_method:true,p_consent_limit:7000,p_consent_due:due};
    assert.match((await db.rpc("app_begin_payment",{...checkout,p_consent_limit:8000})).error?.message??"",/STALE:/);
    const charge=first(must(await db.rpc("app_begin_payment",checkout)) as Charge|Charge[]);
    assert.match((await write({...partial,amount_cents:9000})).error?.message??"",/PAYMENT:/);
    const source=await recordById(db,departure);
    assert.match((await write({...source,data:{...source.data,resources:[alternative]}},[])).error?.message??"",/SCHEDULE:/);
    const settle={p_event_id:"consent_"+charge.id,p_payment:charge.id,p_category:"paid",p_amount:2000,p_currency:"usd",
      p_checkout:"synthetic_checkout",p_intent:"synthetic_intent",p_subscription:null};
    assert.equal(must(await db.rpc("app_apply_payment",settle)),"paid");
    must(await db.from("app_tour_balance_authority").update({state:"ready",provider_customer:"test_customer",provider_method:"test_method"}).eq("reservation_id",booking));
    must(await db.rpc("app_reverse_offline_payment",{p_actor:owner,p_record:booking,p_payment:receipt,p_reason:"Synthetic reversal"}));
    const claimed=must(await db.rpc("app_claim_tour_auto_balances",{p_limit:5}))??[];
    assert.ok(!claimed.some((item:{reservation_id:string})=>item.reservation_id===booking));
    assert.deepEqual(must(await db.from("app_tour_balance_authority").select("state,limit_cents").eq("reservation_id",booking).single()),{state:"fallback",limit_cents:7000});
    const raceRow={...record,id:race,data:{quantity:1,booking_deposit:0}};
    const initial=first(must(await write(raceRow)) as AppRecord|AppRecord[]);
    const request={p_record:race,p_version:initial.version,p_purpose:"booking",p_amount:10000,p_period:null,p_target:"confirmed"};
    const results=await Promise.all([db.rpc("app_begin_payment",request),write({...initial,amount_cents:8000})]);
    assert.equal(results.filter(item=>!item.error).length,1,"A checkout and conflicting price edit cannot both succeed.");
    const current=await recordById(db,race);
    const payment=results[0].error?first(must(await db.rpc("app_begin_payment",{...request,p_version:current.version,p_amount:current.amount_cents})) as Charge|Charge[]):
      first(results[0].data as Charge|Charge[]);
    assert.equal(payment.amount,current.amount_cents);
    must(await db.from("app_records").update({amount_cents:payment.amount-100}).eq("id",race));
    assert.equal(must(await db.rpc("app_apply_payment",{...settle,p_event_id:"race_"+payment.id,p_payment:payment.id,p_amount:payment.amount})),"needs_review");
    must(await db.from("app_provider_events").delete().in("id",[settle.p_event_id,"race_"+payment.id]));
  } finally {
    must(await db.from("app_tour_balance_authority").delete().in("reservation_id",[booking,race]));
    must(await db.from("app_payments").delete().in("record_id",[booking,race]));
    must(await db.from("app_records").delete().in("id",[booking,race]));
    must(await db.from("app_records").delete().in("id",[departure,resource,alternative,activity]));
  }
  console.log("✓ Locked price, resource and exact automatic balance consent safeguards");
}
if(definition.slug==="tour-booking") {
  const key=randomUUID(),offer=randomUUID(),bucket="test-"+randomUUID();
  const check=(label:string,request=randomUUID())=>db.rpc("app_check_intake_attempt",{p_key:request,p_bucket:label,p_offer:offer});
  try {
    for(let count=0;count<12;count++)must(await check(bucket,key));
    assert.match((await check(bucket)).error?.message??"",/RATE_LIMIT:/);
    for(let count=12;count<60;count++)must(await check(bucket+count));
    assert.match((await check(bucket+"other")).error?.message??"",/RATE_LIMIT:/);
    const requester="requester-"+randomUUID(),secondOffer=randomUUID();
    try {
      for(let count=0;count<30;count++)must(await db.rpc("app_check_intake_attempt",{p_key:randomUUID(),p_bucket:bucket+"network"+count,p_offer:secondOffer,p_requester:requester}));
      assert.match((await db.rpc("app_check_intake_attempt",{p_key:randomUUID(),p_bucket:bucket+"rotated",p_offer:secondOffer,p_requester:requester})).error?.message??"",/RATE_LIMIT:/);
    } finally {must(await db.from("app_intake_attempts").delete().eq("offer_id",secondOffer));}
  } finally {must(await db.from("app_intake_attempts").delete().eq("offer_id",offer));}
  console.log("✓ Durable requester and departure limits include failed attempts");
}

if(definition.slug==="tour-booking") {
  const tripIds=Array.from({length:205},()=>randomUUID());
  const last=tripIds.at(-1)!,hidden=randomUUID();
  const departureIds=Array.from({length:252},()=>randomUUID());
  const optionIds=Array.from({length:402},()=>randomUUID());
  const destination="Synthetic paged catalogue";
  try {
    must(await db.from("app_records").insert([...tripIds.map((id,index)=>({id,kind:"activity",status:"active",
      title:"Synthetic trip "+String(index).padStart(3,"0"),data:{public:true,destination,type:"Tour"}})),
      {id:hidden,kind:"activity",status:"active",title:"Synthetic private trip",data:{public:false,destination}}]));
    for(let offset=0;offset<departureIds.length;offset+=100)must(await db.from("app_records").insert(departureIds.slice(offset,offset+100).map((id,index)=>({
      id,kind:"departure",status:"open",title:"Synthetic departure "+(offset+index),starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,
      amount_cents:2500,data:{activity:last,public:true,capacity:4,resources:[],amount:2500}}))));
    for(let offset=0;offset<optionIds.length;offset+=100)must(await db.from("app_records").insert(optionIds.slice(offset,offset+100).map((id,index)=>({
      id,kind:"addon",status:"active",title:"Synthetic option "+(offset+index),data:{activity:last,public:true,amount:100},amount_cents:100}))));
    assert.equal((await getPublicTrip(last))?.departures.length,252);
    assert.equal(await getPublicTrip(hidden),null);
    const index=await listPublicTrips({destination,page:9});
    assert.ok(index.trips.some(row=>row.id===last));
    assert.equal(index.pages,9);
    const catalog=await publicCatalog();
    assert.equal(catalog.catalog.reservation.filter(row=>row.detail.activity===last).length,252);
    assert.equal(catalog.options.filter(row=>row.activity===last).length,402);
    assert.ok(!catalog.catalog.enquiry.some(row=>row.id===hidden));
    const saved=await submitIntake(parse(intakeSchema,{requestId:randomUUID(),mode:"reservation",offer:departureIds.at(-1),
      name:"Synthetic catalogue guest",email:"catalogue-"+randomUUID()+"@example.test",data:{quantity:1,addons:[optionIds.at(-1)]}}));
    const booking=await recordById(db,saved.id);
    assert.equal(booking.parent_id,departureIds.at(-1));
    must(await db.from("app_records").delete().eq("id",saved.id));
    must(await db.from("app_records").delete().eq("id",booking.customer_id));
  }finally {
    for(const ids of [optionIds,departureIds,[...tripIds,hidden]])for(let offset=0;offset<ids.length;offset+=100)
      must(await db.from("app_records").delete().in("id",ids.slice(offset,offset+100)));
  }
  console.log("✓ Direct and paged published catalogue, departures and options");
}

if(definition.slug==="tour-booking") {
  const activity=randomUUID(),departure=randomUUID(),occupied=randomUUID();
  const records:AppRecord[]=[];
  try {
    must(await db.from("app_records").insert([
      {id:activity,kind:"activity",title:"Synthetic free trip",status:"active",data:{public:true,auto_waitlist:true,allow_pay_later:true}},
      {id:departure,kind:"departure",title:"Synthetic sold-out departure",status:"open",starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,
        data:{activity,resources:[],capacity:1,public:true,amount:0}}
    ]));
    must(await db.from("app_records").insert({id:occupied,kind:"reservation",title:"Occupied places",status:"confirmed",parent_id:departure,
      starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,data:{quantity:1}}));
    must(await db.from("app_allocations").insert({record_id:occupied,resource_id:departure,starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,quantity:1}));
    const request=parse(intakeSchema,{requestId:randomUUID(),mode:"reservation",offer:departure,name:"Synthetic guest",
      email:"waitlist-"+randomUUID()+"@example.test",payLater:true,data:{quantity:1}});
    await assert.rejects(()=>submitIntake(request),/too few spaces/);
    const accepted=await submitIntake({...request,waitlist:true});
    assert.equal(accepted.status,"waitlisted");
    records.push(await recordById(db,accepted.id));
    await portalAction(accepted.portal.split("/").pop()!,"message","Synthetic guest request");
    const change=first(must(await db.from("app_records").select("*").eq("kind","change_request").eq("parent_id",accepted.id).single())) as AppRecord;
    assert.equal(change.data.intake_contact_id,records[0].customer_id);
    assert.equal((await guestContact(db,change))?.smsConsent,false);
    must(await db.from("app_records").delete().eq("id",change.id));
    await processTourWaitlist();
    assert.equal((await recordById(db,accepted.id)).status,"waitlisted");
    must(await db.from("app_allocations").delete().eq("record_id",occupied));
    await processTourWaitlist();
    assert.equal((await recordById(db,accepted.id)).status,"requested");
    assert.deepEqual(must(await db.from("app_allocations").select("record_id").eq("record_id",accepted.id)),[]);
    const account=first(must(await db.from("app_profiles").select("*").eq("customer_id",fixture.ids.member).single()));
    must(await db.from("app_records").update({amount_cents:2500,data:{activity,resources:[],capacity:1,public:true,amount:2500}}).eq("id",departure));
    must(await db.from("app_allocations").insert({record_id:occupied,resource_id:departure,starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,quantity:1}));
    const returning=await submitIntake({...request,requestId:randomUUID(),email:fixture.guestEmail,waitlist:true},account);
    assert.equal(returning.status,"waitlisted");
    records.push(await recordById(db,returning.id));
    must(await db.from("app_allocations").delete().eq("record_id",occupied));
    await processTourWaitlist();
    assert.equal((await recordById(db,returning.id)).status,"confirmed");
    const past=new Date(Date.now()-86400000).toISOString(),end=new Date(Date.now()-82800000).toISOString();
    must(await db.from("app_records").update({starts_at:past,ends_at:end}).eq("id",departure));
    await portalAction(accepted.portal.split("/").pop()!,"cancel","");
    assert.equal((await recordById(db,accepted.id)).status,"cancelled");
  } finally {
    if(records.length) {
      const ids=records.map(row=>row.id);
      must(await db.from("app_messages").delete().in("record_id",ids));
      must(await db.from("app_records").delete().in("id",ids));
      must(await db.from("app_records").delete().in("id",records.map(row=>row.customer_id!).filter(id=>id!==fixture.ids.member)));
    }
    must(await db.from("app_records").delete().eq("id",occupied));
    must(await db.from("app_records").delete().in("id",[departure,activity]));
  }
  console.log("✓ Explicit anonymous waitlist classification, unheld review and cancellation");
}

const resource = first(must(await db.from("app_records").insert({kind:"resource",title:"Synthetic race room",
  status:"active",data:{capacity:1}}).select("*").single()) as AppRecord|null);
const idA = randomUUID();
const idB = randomUUID();
const body = (id:string,title:string,hold?:string) => ({
  p_actor:null,p_row:{id,kind:"test_booking",title,status:"pending",version:0,starts_at:fixture.unusedAt,
    ends_at:fixture.unusedEnd,hold_until:hold ?? null,amount_cents:7500},p_resources:[resource.id],p_quantity:1,
});
const hold = new Date(Date.now()+1800000).toISOString();
const results = await Promise.all([
  db.rpc("app_save_record",body(idA,"Concurrent visitor A",hold)),
  db.rpc("app_save_record",body(idB,"Concurrent visitor B",hold)),
]);
try {
  assert.equal(results.filter(({error})=>error===null).length,1);
  assert.match(results.find(({error})=>error)?.error?.message ?? "",/CAPACITY:/);
  const winner = first(results.find(({error})=>!error)!.data as AppRecord|AppRecord[]);
  const charge = first(must(await db.rpc("app_begin_payment",{p_record:winner.id,p_version:winner.version,
    p_purpose:"booking",p_amount:7500,p_period:null,p_target:"confirmed"})) as Charge|Charge[]);
  const past = new Date(Date.now()-60000).toISOString();
  must(await db.from("app_records").update({hold_until:past}).eq("id",winner.id));
  must(await db.from("app_allocations").update({expires_at:past}).eq("record_id",winner.id));
  const nextId = winner.id===idA ? idB:idA;
  const next = first(must(await db.rpc("app_save_record",body(nextId,"New visitor",hold))) as AppRecord|AppRecord[]);
  const event = {p_event_id:"evt_database_"+charge.id,p_payment:charge.id,p_category:"paid",
    p_amount:7500,p_currency:"usd",p_checkout:"checkout_fixture",p_intent:"intent_fixture",p_subscription:null};
  assert.equal(must(await db.rpc("app_apply_payment",event)),"needs_review");
  assert.equal(must(await db.rpc("app_apply_payment",event)),"duplicate");
  const confirmed = first(must(await db.from("app_records").select("*").eq("id",winner.id).single()) as AppRecord|null);
  assert.equal(confirmed.status,"pending");
  assert.equal(confirmed.data.payment_status,"needs_review");
  assert.equal(next.status,"pending");
  must(await db.from("app_provider_events").delete().eq("id",event.p_event_id));
  must(await db.from("app_payments").delete().eq("id",charge.id));
} finally {
  must(await db.from("app_records").delete().in("id",[idA,idB]));
  must(await db.from("app_records").delete().eq("id",resource.id));
}
console.log("✓ Concurrent capacity, expired-hold reconciliation, and idempotent payment events");


if (definition.slug === "studio-booking") {
  const passId = randomUUID();
  const bookingId = randomUUID();
  const renewalId = "evt_renewal_" + passId;
  const failedId = "evt_failed_" + passId;
  must(await db.from("app_records").insert([{id:passId,kind:"pass",title:"Synthetic membership cycle",status:"active",
    customer_id:fixture.ids.member,data:{credits:5}},
    {id:bookingId,kind:"enrollment",title:"Synthetic previous-cycle visit",status:"checked_in",customer_id:fixture.ids.member,data:{}}]));
  const charge = first(must(await db.from("app_payments").insert({record_id:passId,purpose:"membership",amount:5000,
    currency:"usd",status:"paid",period:"month",provider_subscription:"sub_cycle_fixture"}).select("*").single()) as Charge|null);
  try {
    must(await db.from("app_credit_uses").insert({pass_id:passId,enrollment_id:bookingId,cycle:0}));
    const next = {p_event_id:renewalId,p_payment:charge.id,p_category:"renewal",p_amount:5000,p_currency:"usd",
      p_checkout:null,p_intent:null,p_subscription:"sub_cycle_fixture",p_occurred_at:10};
    assert.equal(must(await db.rpc("app_apply_payment",next)),"active");
    assert.equal(must(await db.rpc("app_apply_payment",next)),"duplicate");
    const renewed = first(must(await db.from("app_records").select("*").eq("id",passId).single()) as AppRecord|null);
    assert.equal(renewed.data.credit_cycle,1);
    assert.deepEqual(must(await db.from("app_credit_uses").select("enrollment_id").eq("pass_id",passId).eq("cycle",1)),[]);
    assert.equal(must(await db.rpc("app_apply_payment",{...next,p_event_id:failedId,p_category:"renewal_failed",p_occurred_at:20})),"overdue");
    const failed = first(must(await db.from("app_records").select("*").eq("id",passId).single()) as AppRecord|null);
    assert.equal(failed.status,"overdue");
  } finally {
    must(await db.from("app_provider_events").delete().in("id",[renewalId,failedId]));
    must(await db.from("app_credit_uses").delete().eq("pass_id",passId));
    must(await db.from("app_payments").delete().eq("record_id",passId));
    must(await db.from("app_records").delete().in("id",[bookingId,passId]));
  }
  console.log("✓ Recurring membership renewal resets credits and failed billing marks the pass overdue");
}

if (definition.slug === "tour-booking") {
  const gear = first(must(await db.from("app_records").insert({
    kind:"resource",title:"Synthetic shared equipment",status:"active",data:{capacity:3},
  }).select("*").single()) as AppRecord|null);
  const start = Date.parse(fixture.unusedAt);
  const transition = new Date(start + 3600000).toISOString();
  const ids = Array.from({length:3},() => randomUUID());
  const departure = first(must(await db.from("app_records").insert({
    kind:"departure",title:"Synthetic departure availability",status:"open",starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,
    data:{activity:fixture.ids.activity,capacity:6,resources:[gear.id],public:true},
  }).select("*").single()) as AppRecord|null);
  const spots = async () => {
    const rows = must(await db.rpc("app_departure_availability",{p_departures:[departure.id]})) as {id:string;available:number}[];
    return first(rows).available;
  };

  try {
    assert.equal(await spots(),3);
    const [firstUse,laterUse,expiredUse] = ids;
    const liveHold = new Date(Date.now()+1800000).toISOString();
    const attempt = async (id:string,from:string,to:string,hold:string|null) =>
      must(await db.rpc("app_save_record",{p_actor:null,p_row:{id,kind:"test_booking",title:"Synthetic occupancy",
        status:"pending",version:0,starts_at:from,ends_at:to,hold_until:hold},p_resources:[gear.id],p_quantity:1}));
    await attempt(firstUse,fixture.unusedAt,transition,liveHold);
    await attempt(laterUse,transition,fixture.unusedEnd,null);
    await attempt(expiredUse,fixture.unusedAt,fixture.unusedEnd,new Date(Date.now()-60000).toISOString());
    assert.equal(await spots(),2,"Disjoint uses count by peak occupancy, and expired holds free their capacity.");
    must(await db.from("app_allocations").update({expires_at:liveHold}).eq("record_id",expiredUse));
    assert.equal(await spots(),1,"An overlapping active hold also reduces sellable capacity.");
  } finally {
    must(await db.from("app_records").delete().in("id",ids));
    must(await db.from("app_records").delete().eq("id",departure.id));
    must(await db.from("app_records").delete().eq("id",gear.id));
  }
  console.log("✓ Live availability accounts for shared equipment, overlapping use, and expired holds");
}

const ownerId = (JSON.parse(readFileSync("artifacts/demo.json","utf8")) as {owner:string}).owner;
const offlineId = randomUUID();
const invoice = first(must(await db.from("app_records").insert({kind:"invoice",title:"Synthetic offline payment test",
  status:"open",amount_cents:5000}).select("*").single()) as AppRecord|null);
const recordReceipt = (request:string,cents:number) => db.rpc("app_record_offline_payment",{
  p_actor:ownerId,p_record:invoice.id,p_key:request,p_amount:cents,p_tender:"check",p_note:"Synthetic check",
  p_received:"2026-11-27T20:00:00.000Z",p_purpose:"invoice",p_target:"paid",
});
try {
  const [one,two] = await Promise.all([recordReceipt(offlineId,1500),recordReceipt(offlineId,1500)]);
  assert.equal(one.error,null,one.error?.message);
  assert.equal(two.error,null,two.error?.message);
  const receipts = must(await db.from("app_payments").select("*").eq("record_id",invoice.id)) as Charge[];
  assert.equal(receipts.length,1,"A duplicate receipt key posts the same payment once.");
  assert.equal(receipts[0].tender,"check");
  const tooMuch = await recordReceipt(randomUUID(),3501);
  assert.match(tooMuch.error?.message ?? "",/remaining balance/);
  const changed = await db.rpc("app_reverse_offline_payment",{
    p_actor:ownerId,p_record:invoice.id,p_payment:offlineId,p_reason:"Duplicate check entry",
  });
  assert.equal(changed.error,null,changed.error?.message);
  const updated = first(must(await db.from("app_records").select("*").eq("id",invoice.id).single()) as AppRecord|null);
  assert.equal(updated.data.paid_cents,0);
  assert.equal(updated.status,"open");
  console.log("✓ Offline receipt retries, balance and reversal");
} finally {
  must(await db.from("app_payments").delete().eq("record_id",invoice.id));
  must(await db.from("app_records").delete().eq("id",invoice.id));
}
