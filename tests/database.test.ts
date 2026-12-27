import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { loadEnvFile } from "node:process";
import { createClient } from "@supabase/supabase-js";
import { admin, first, integrationsMode, must, publicConfig } from "../lib/database";
import { definition } from "../lib/definition";
import { canView,type AppRecord,type Charge,type Profile } from "../lib/model";

loadEnvFile(".env.local");
assert.equal(integrationsMode(),"demo","Tests require a loopback database with synthetic data.");
const fixture = JSON.parse(readFileSync("artifacts/demo.json","utf8")) as {
  ids:Record<string,string>;ownerEmail:string;guestEmail:string;scopedEmail:string;password:string;
  unusedAt:string;unusedEnd:string;
};
const db = admin();
const url = publicConfig();
const newClient = () => createClient(url.url,url.key,{auth:{persistSession:false,autoRefreshToken:false}});
const guest = newClient();
const staff = newClient();
const anon = newClient();
const auth = await guest.auth.signInWithPassword({email:fixture.guestEmail,password:fixture.password});
assert.equal(auth.error,null,"A synthetic customer can use Supabase Auth.");
assert.equal((await staff.auth.signInWithPassword({email:fixture.scopedEmail,password:fixture.password})).error,null);
assert.deepEqual(must(await guest.from("app_records").select("id")),[],"Customers use the filtered API, not raw sensitive records.");
assert.deepEqual(must(await staff.from("app_records").select("id").eq("id",fixture.ids.remote)),[]);
const scopedUser = (await staff.auth.getUser()).data.user;
assert.ok(scopedUser);
const remoteSite = first(must(await db.from("app_records").select("location_id").eq("id",fixture.ids.remote).single()));
try {
  must(await db.from("app_profiles").update({role:"manager"}).eq("id",scopedUser.id));
  must(await db.from("app_records").update({location_id:fixture.ids.site}).eq("id",fixture.ids.remote));
  const visibleLocations = must(await staff.from("app_records").select("id")
    .in("id",[fixture.ids.site,fixture.ids.remote]));
  assert.deepEqual(visibleLocations,[{id:fixture.ids.site}],"A location uses its own ID even when a legacy row stored a parent location.");

  const recordId = randomUUID();
  const paymentId = randomUUID();
  must(await db.from("app_records").insert({id:recordId,kind:"reservation",title:"Scoped cash receipt",status:"confirmed",
    location_id:fixture.ids.site,amount_cents:2000}));
  try {
    const paid = first(must(await db.rpc("app_record_offline_payment",{
      p_actor:scopedUser.id,p_record:recordId,p_key:paymentId,p_amount:500,p_tender:"cash",p_note:"",
      p_received:new Date().toISOString(),p_purpose:"booking",p_target:null,
    })) as AppRecord | AppRecord[]);
    assert.equal(paid.data.paid_cents,500);
    must(await db.from("app_records").update({location_id:fixture.ids.remote}).eq("id",recordId));
    const reversed = await db.rpc("app_reverse_offline_payment",{
      p_actor:scopedUser.id,p_record:recordId,p_payment:paymentId,p_reason:"Synthetic test",
    });
    assert.match(reversed.error?.message ?? "",/manager with access to this location/);
    const receipt = first(must(await db.from("app_payments").select("status").eq("id",paymentId).single()));
    assert.equal(receipt.status,"paid");
  } finally {
    must(await db.from("app_payments").delete().eq("id",paymentId));
    must(await db.from("app_records").delete().eq("id",recordId));
  }
} finally {
  must(await db.from("app_records").update({location_id:remoteSite.location_id}).eq("id",fixture.ids.remote));
  must(await db.from("app_profiles").update({role:"staff"}).eq("id",scopedUser.id));
}
assert.ok((await anon.from("app_records").select("id")).error,"Anonymous callers cannot read application records.");
const unauthorized = await guest.rpc("app_save_record",{p_actor:null,p_row:{id:randomUUID(),kind:"job",title:"Guest write",status:"new"}});
assert.ok(unauthorized.error,"Authenticated customers cannot directly invoke privileged mutation.");
console.log("✓ Migrations, authentication, row access, and restricted RPCs");

{
  const userId = auth.data.user?.id;
  assert.ok(userId);
  const profile = first(must(await db.from("app_profiles").select("*").eq("id",userId).single())) as Profile;
  const email = fixture.guestEmail;
  const randomBucket = randomUUID();
  const intake = (requestId:string,phone:string,smsConsent:boolean,verifiedProfileId?:string) => db.rpc("app_create_intake",{
    p_key:requestId,p_bucket:randomBucket,p_contact:{name:"Synthetic enquiry guest",email,phone,sms_consent:smsConsent,
      verified_profile_id:verifiedProfileId},
    p_row:{id:randomUUID(),kind:"enquiry",title:"Synthetic enquiry",status:"new",location_id:fixture.ids.site,data:{}},
    p_resources:[],p_quantity:1,p_credit:null,p_token_hash:requestId.replaceAll("-",""),
    p_token_expires:new Date(Date.now()+3600000).toISOString(),
  });
  const firstId = randomUUID();
  const firstEnquiry = first(must(await intake(firstId,"+14155550131",true)) as AppRecord | AppRecord[]);
  const secondEnquiry = first(must(await intake(randomUUID(),"+14155550132",false)) as AppRecord | AppRecord[]);
  const replay = first(must(await intake(firstId,"+14155550131",true)) as AppRecord | AppRecord[]);
  assert.notEqual(firstEnquiry.customer_id,profile.customer_id);
  assert.equal(canView(profile,firstEnquiry),false);
  assert.notEqual(secondEnquiry.customer_id,firstEnquiry.customer_id);
  assert.equal(replay.id,firstEnquiry.id);
  assert.equal(replay.customer_id,firstEnquiry.customer_id);
  const secondContact = first(must(await db.from("app_records").select("data").eq("id",secondEnquiry.customer_id).single()));
  assert.equal(secondContact.data.phone,"+14155550132");
  assert.equal(secondContact.data.sms_consent,false);
  const {messageContact,processMessages,queueMessage} = await import("../lib/messages");
  const delivery = await messageContact(db,secondEnquiry);
  assert.equal(delivery?.phone,"+14155550132");
  assert.equal(delivery?.sms,false);
  const verified = first(must(await intake(randomUUID(),"+14155550133",false,userId)) as AppRecord | AppRecord[]);
  assert.equal(verified.customer_id,profile.customer_id);
  assert.equal(canView(profile,verified),true);
  assert.equal((await messageContact(db,verified))?.phone,"+14155550133");
  const savedContact = first(must(await db.from("app_records").select("data").eq("id",profile.customer_id).single()));
  try {
    must(await db.from("app_records").update({data:{...savedContact.data,sms_consent:false}}).eq("id",profile.customer_id));
    const optedIn = first(must(await intake(randomUUID(),savedContact.data.phone,true,userId)) as AppRecord | AppRecord[]);
    assert.equal((await messageContact(db,optedIn))?.sms,true);
  } finally {
    must(await db.from("app_records").update({data:savedContact.data}).eq("id",profile.customer_id));
  }
  const review = first(must(await db.from("app_records").update({data:{...verified.data,intake_contact_state:"review"}})
    .eq("id",verified.id).select("*").single())) as AppRecord;
  assert.equal(canView(profile,review),false);
  assert.equal(await messageContact(db,review),null);
  const sms = {channel:"sms" as const,subject:"Synthetic enquiry",body:"Synthetic message"};
  const bookingId = randomUUID();
  const {portalAction,tokenHash} = await import("../lib/intake");
  const portalToken = randomUUID().replaceAll("-", "");
  const phone = "+14155550131";
  const laterStop = {p_phone:phone,p_active:true,p_message_sid:"SM"+randomUUID().replaceAll("-",""),
    p_occurred_at:new Date().toISOString()};
  try {
    must(await db.from("app_records").insert({id:bookingId,kind:"reservation",title:"Synthetic contact booking",
      status:"confirmed",customer_id:profile.customer_id,location_id:fixture.ids.site,data:verified.data}));
    must(await db.from("app_portal_links").insert({record_id:bookingId,token_hash:tokenHash(portalToken),
      expires_at:new Date(Date.now()+3600000).toISOString()}));
    await portalAction(portalToken,"message","Please confirm the meeting point.");
    const child = first(must(await db.from("app_records").select("*").eq("parent_id",bookingId).single())) as AppRecord;
    assert.equal((await messageContact(db,child))?.phone,"+14155550133");
    await assert.rejects(queueMessage(child,sms),/opt-in/);
    await assert.rejects(queueMessage(review,sms),/Verify the guest contact/);
    await assert.rejects(queueMessage(secondEnquiry,sms),/opt-in/);
    must(await db.from("app_records").update({data:{email,phone,sms_consent:false}}).eq("id",firstEnquiry.customer_id));
    await assert.rejects(queueMessage(firstEnquiry,sms),/opt-in/);
    must(await db.from("app_records").update({data:{email,phone,sms_consent:true}}).eq("id",firstEnquiry.customer_id));
    await queueMessage(firstEnquiry,sms);
    must(await db.rpc("app_apply_twilio_sms_consent",laterStop));
    await assert.rejects(queueMessage(firstEnquiry,sms),/opted out/);
    await processMessages();
    const processed = first(must(await db.from("app_messages").select("recipient,status").eq("record_id",firstEnquiry.id).single()));
    assert.deepEqual(processed,{recipient:phone,status:"suppressed"});
  } finally {
    must(await db.from("app_records").delete().eq("parent_id",bookingId));
    must(await db.from("app_records").delete().eq("id",bookingId));
    must(await db.from("app_messages").delete().eq("record_id",firstEnquiry.id));
    must(await db.from("app_sms_opt_out").delete().eq("phone",phone));
    must(await db.from("app_provider_events").delete().eq("provider","twilio_sms_consent").eq("id",laterStop.p_message_sid));
  }
  console.log("✓ Separate public intake contacts, consent, and retry identity");
}

{
  const {queueMessage} = await import("../lib/messages");
  const enquiry = first(must(await db.from("app_records").insert({kind:"enquiry",title:"Synthetic legacy notices",
    status:"new",customer_id:fixture.ids.member,location_id:fixture.ids.site}).select("*").single())) as AppRecord;
  const differentRecipient = randomUUID();
  const sameRecipient = randomUUID();
  const notice = (dedup:string) => ({channel:"email" as const,subject:"Synthetic reminder",body:"Synthetic reminder",dedup});
  try {
    must(await db.from("app_messages").insert([
      {record_id:enquiry.id,channel:"email",recipient:"previous-guest@example.test",subject:"Legacy reminder",body:"Legacy reminder",
        status:"sent",attempts:1,guest_authority:0,dedup_key:differentRecipient},
      {record_id:enquiry.id,channel:"email",recipient:fixture.guestEmail,subject:"Legacy reminder",body:"Legacy reminder",
        status:"retry",attempts:1,guest_authority:0,dedup_key:sameRecipient},
    ]));
    assert.equal((await queueMessage(enquiry,notice(differentRecipient))).status,"queued");
    assert.equal((await queueMessage(enquiry,notice(differentRecipient))).status,"already_queued");
    assert.equal((await queueMessage(enquiry,notice(sameRecipient))).status,"already_queued");
  } finally {
    must(await db.from("app_messages").delete().eq("record_id",enquiry.id));
    must(await db.from("app_records").delete().eq("id",enquiry.id));
  }
  console.log("✓ Legacy notice deduplication follows the verified recipient");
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

if (["127.0.0.1","localhost","[::1]"].includes(new URL(url.url).hostname)) {
  const departure = first(must(await db.from("app_records").insert({kind:"departure",status:"open",
    title:"Synthetic admission policy departure",location_id:fixture.ids.site,starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,
    data:{activity:fixture.ids.activity,public:true,capacity:5},
  }).select("*").single()) as AppRecord|null);
  const bucket = randomUUID();
  const accountBucket = randomUUID();
  const candidates:AppRecord[] = [];
  const intake = (id:string,amount:number,profile?:string,account?:string,emailBucket=bucket) => db.rpc("app_create_intake",{
    p_key:id,p_bucket:emailBucket,p_contact:{name:"Synthetic booking guest",email:fixture.guestEmail,verified_profile_id:profile},
    p_row:{id:randomUUID(),kind:"reservation",status:"confirmed",title:"Synthetic booking",location_id:fixture.ids.site,
      parent_id:departure.id,starts_at:departure.starts_at,ends_at:departure.ends_at,amount_cents:amount,data:{quantity:1},requester_hash:account},
    p_resources:[departure.id],p_quantity:1,p_credit:null,p_token_hash:id.replaceAll("-",""),
    p_token_expires:new Date(Date.now()+3600000).toISOString(),
  });
  try {
    const id=randomUUID();
    for (const [key,amount] of [[id,0],[randomUUID(),1000],[randomUUID(),1000],[randomUUID(),1000]] as const) {
      const row=first(must(await intake(key,amount,undefined,accountBucket)) as AppRecord | AppRecord[]);
      candidates.push(row);
      assert.equal(row.status,"requested");
      assert.equal(row.hold_until,null);
    }
    assert.deepEqual(must(await db.from("app_allocations").select("record_id").eq("resource_id",departure.id)),[]);
    assert.match((await intake(randomUUID(),1000)).error?.message??"",/^RATE_LIMIT:/);
    assert.match((await intake(randomUUID(),1000,undefined,accountBucket,randomUUID())).error?.message??"",/^RATE_LIMIT:/);
    assert.equal(first(must(await intake(id,0)) as AppRecord | AppRecord[]).id,candidates[0].id);
    const moved={starts_at: new Date(Date.parse(fixture.unusedAt)+86400000).toISOString(),
      ends_at: new Date(Date.parse(fixture.unusedEnd)+86400000).toISOString()};
    must(await db.from("app_records").update(moved).eq("id",departure.id));
    const approval=await db.rpc("app_save_record",{p_actor:null,p_row:{...candidates[0],status:"confirmed"},
      p_resources:[departure.id],p_quantity:1});
    assert.match(approval.error?.message??"",/^SCHEDULE: The departure changed/);
    const staleHold=await db.rpc("app_save_record",{p_actor:null,p_row:{kind:"reservation",id:randomUUID(),status:"pending",
      title:"Synthetic stale paid hold",parent_id:departure.id,starts_at:departure.starts_at,ends_at:departure.ends_at,
      hold_until:new Date(Date.now()+1800000).toISOString(),amount_cents:1000},p_resources:[departure.id],p_quantity:1});
    assert.match(staleHold.error?.message??"",/^SCHEDULE: The departure time changed/);
    assert.deepEqual(must(await db.from("app_allocations").select("record_id").eq("resource_id",departure.id)),[]);
    must(await db.from("app_records").update({starts_at:departure.starts_at,ends_at:departure.ends_at}).eq("id",departure.id));
    const verified=first(must(await intake(randomUUID(),1000,auth.data.user!.id)) as AppRecord | AppRecord[]);
    candidates.push(verified);
    assert.equal(verified.status,"confirmed");
    const allocated=must(await db.from("app_allocations").select("record_id").eq("resource_id",departure.id));
    assert.deepEqual(allocated,[{record_id:verified.id}]);
  } finally {
    for (const row of candidates) must(await db.from("app_records").delete().eq("id",row.id));
    const contacts=candidates.filter(row=>row.data.intake_contact_account===false).map(row=>row.customer_id!);
    if (contacts.length) must(await db.from("app_records").delete().in("id",contacts));
    must(await db.from("app_records").delete().eq("id",departure.id));
  }
  console.log("✓ Public booking approval, requester limits, retry identity, and verified capacity");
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
