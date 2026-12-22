import {intakeRequester} from "../lib/intake";
import {searchOrigin} from "../lib/public-seo";
import { contactDelivery } from "../lib/guest-contact";
import { prepareTwilioSms, submitTwilioSms, twilioInboundMessageTime } from "../lib/twilio";
import assert from "node:assert/strict";
import test from "node:test";
import { definition } from "../lib/definition";
import { canView, type AppDefinition, type AppRecord, type Entity, type Profile } from "../lib/model";
import { allowedPayments } from "../lib/payment-rules";
import { csvCell, readCsv } from "../lib/csv";
import { e164, localInput, moneyCents, normalizeDraft, toInstant, totalAmount } from "../lib/validation";

const app:AppDefinition = definition;
test("assigned locations constrain manager and vendor record access", () => {
  const profile:Profile = {id:"operator",name:"Operator",role:"manager",location_id:"north",customer_id:null,active:true};
  const row:AppRecord = {id:"booking",kind:"reservation",title:"Booking",status:"confirmed",data:{},
    location_id:"north",customer_id:null,assignee_id:profile.id,parent_id:null,starts_at:null,ends_at:null,
    hold_until:null,amount_cents:0,version:1,created_at:"",updated_at:""};
  const remote = {...row,location_id:"south"};
  assert.equal(canView(profile,row),true);
  assert.equal(canView(profile,remote),false);
  assert.equal(canView(profile,{...row,kind:"location",id:"north",location_id:null}),true);
  assert.equal(canView({...profile,role:"owner"},remote),true);
  assert.equal(canView({...profile,location_id:null},remote),true);
  assert.equal(canView({...profile,role:"vendor"},row),true);
  assert.equal(canView({...profile,role:"vendor"},remote),false);
  assert.equal(canView({...profile,role:"vendor"},{...row,assignee_id:null}),false);
});
test("guest contact delivery respects the request and current verified details",()=>{
  const contact:AppRecord={id:"guest",kind:"customer",title:"Guest",status:"active",data:{email:"member@example.test",phone:"+14155550101",sms_consent:true},
    customer_id:null,location_id:null,assignee_id:null,parent_id:null,starts_at:null,ends_at:null,hold_until:null,amount_cents:0,version:1,created_at:"",updated_at:""};
  const record={...contact,id:"booking",kind:"reservation",customer_id:contact.id,data:{intake_contact_id:contact.id,
    intake_contact_version:1,intake_name:"New guest",intake_email:"member@example.test",intake_phone:"+14155550102",intake_sms_consent:false}};
  assert.equal(contactDelivery({...record,data:{...record.data,intake_original_phone:"+14155550101"}},contact)?.phone,"+14155550102");
  assert.equal(contactDelivery({...record,data:{...record.data,intake_original_phone:"+14155550101"}},contact)?.smsConsent,false);
  const captured={...record,data:{...record.data,intake_original_phone:"+14155550101",intake_original_email:"member@example.test"}};
  assert.equal(contactDelivery(captured,{...contact,version:2})?.phone,"+14155550102");
  assert.equal(contactDelivery(captured,{...contact,version:2,data:{...contact.data,phone:"+14155550109",contact_verified:true}}),null);
  assert.equal(contactDelivery({...record,data:{}},contact),null);
  assert.equal(contactDelivery({...captured,data:{...captured.data,legacy_guest_review:true}},{...contact,data:{...contact.data,contact_verified:true}}),null);
  assert.equal(contactDelivery(record,{...contact,id:"other"}),null);
  assert.equal(contactDelivery(captured,{...contact,version:2,data:{...contact.data,contact_verified:true}})?.smsConsent,false);
});
test("only authenticated accounts or the trusted hosted address identify intake requesters",()=>{
  const request=new Request("https://example.test",{headers:{"x-forwarded-for":"192.0.2.11","x-vercel-forwarded-for":"192.0.2.12"}});
  assert.equal(intakeRequester(request,null,"0"),null);
  assert.equal(intakeRequester(request,null,"1"),"network:192.0.2.12");
  const profile:Profile={id:"member",name:"Guest",role:"customer",active:true,customer_id:"guest",location_id:null};
  assert.equal(intakeRequester(request,profile,"1"),"account:member");
});
test("public indexing requires an explicit canonical production origin",()=>{
  const env={PUBLIC_INDEXING_ENABLED:"true",APP_URL:"https://booking.example.test",VERCEL_ENV:"production",INTEGRATIONS_MODE:"live",NODE_ENV:"production"} as NodeJS.ProcessEnv;
  assert.equal(searchOrigin(env),"https://booking.example.test");
  assert.equal(searchOrigin({...env,PUBLIC_INDEXING_ENABLED:"false"}),null);
  assert.equal(searchOrigin({...env,VERCEL_ENV:"preview"}),null);
  assert.equal(searchOrigin({...env,INTEGRATIONS_MODE:"demo"}),null);
  assert.equal(searchOrigin({...env,APP_URL:"http://booking.example.test"}),null);
  assert.equal(searchOrigin({...env,APP_URL:"https://booking.example.test/portal"}),null);
});
test("vertical forms and transitions only reference supported business records", () => {
  const kinds = new Set(app.entities.map(({key})=>key));
  assert.equal(kinds.size,app.entities.length);
  for (const entity of app.entities) {
    for (const field of entity.fields) if(field.target) assert.ok(kinds.has(field.target),entity.key+"."+field.key);
    for (const next of Object.values(entity.flow ?? {})) {
      assert.ok(next.every((state)=>entity.states.includes(state)),entity.key);
    }
    if(entity.reserve?.occurrence) assert.ok(entity.fields.some(({key})=>key===entity.reserve?.occurrence),entity.key);
    for(const link of entity.conversion ?? []) assert.ok(kinds.has(link.target),entity.key);
  }
  for (const mode of app.intake) {
    const entity = app.entities.find(({key})=>key===mode.kind)!;
    assert.ok(entity?.states.includes(mode.status),mode.key);
    assert.ok(mode.fields.every((key)=>entity.fields.some((field)=>field.key===key)),mode.key);
    if (mode.catalog) assert.ok(kinds.has(mode.catalog));
  }
});
test("locations normalize daylight-saving gaps and overlaps", () => {
  assert.equal(toInstant("2026-03-08T01:30","America/Los_Angeles"),"2026-03-08T09:30:00.000Z");
  assert.throws(()=>toInstant("2026-03-08T02:30","America/Los_Angeles"),/does not occur/);
  assert.throws(()=>toInstant("2026-02-31T12:00","America/Los_Angeles"),/calendar date/);
  assert.equal(toInstant("2026-11-01T01:30","America/Los_Angeles"),"2026-11-01T08:30:00.000Z");
  assert.equal(localInput("2026-11-01T09:30:00Z","America/Los_Angeles"),"2026-11-01T01:30");
});
test("totals use integer cents and enforce bounds", () => {
  assert.equal(moneyCents("10.03"),1003);
  assert.throws(()=>moneyCents("1.001"),/two decimals/);
  assert.equal(totalAmount({discount:500,tax_percent:10,fees:250,line_items:[
    {description:"Work",quantity:3,unit_cents:2050},
  ]}),6465);
});
test("form normalization rejects empty required fields and preserves server-derived fields", () => {
  const entity:Entity = {key:"sample",label:"Sample",plural:"Samples",description:"Demo",icon:"inbox",section:"operations",
    fields:[{key:"guest",label:"Guest",type:"text",required:true}],states:["new"]};
  assert.throws(()=>normalizeDraft(entity,{title:"Sample",kind:"sample",data:{guest:""}},"UTC"),/required/);
  const previous = {data:{guest:"Avery",paid_cents:340}};
  assert.deepEqual(normalizeDraft(entity,{title:"Sample",kind:"sample",data:{paid_cents:0}},"UTC",previous),
    {guest:"Avery",paid_cents:340,timezone:"UTC"});
});
test("CSV round trips quoted values safely and blocks spreadsheet formula execution", () => {
  assert.deepEqual(readCsv('title,note\r\n"Avery, Casey","Line 1\nLine ""2"""'),[{title:"Avery, Casey",note:'Line 1\nLine "2"'}]);
  assert.throws(()=>readCsv("title,title\nA,B"),/unique/);
  assert.equal(csvCell("=SUM(A1:A2)"),'"\'=SUM(A1:A2)"');
});
test("deposit and balance rules use posted payments and exclude expired holds", () => {
  const entity:Pick<Entity,"payments"> = {payments:[{purpose:"deposit",label:"Deposit",states:["accepted"],amount:"deposit"},
    {purpose:"balance",label:"Balance",states:["accepted"],amount:"balance"}]};
  const row = {status:"accepted",amount_cents:1500,hold_until:null,data:{deposit:300,paid_cents:300}};
  assert.deepEqual(allowedPayments(entity,row).map(({amount})=>amount),[1200]);
  assert.equal(allowedPayments(entity,{...row,hold_until:"2000-01-01T00:00:00Z"}).length,0);
});
test("a retained booking deposit never exceeds the current unpaid total",()=>{
  const row={status:"pending",hold_until:null,amount_cents:5000,data:{booking_deposit:8000,paid_cents:1000}};
  const entity=app.entities.find(item=>item.key==="reservation")!;
  assert.deepEqual(allowedPayments(entity,row).map(item=>[item.purpose,item.amount]),[["deposit",4000]]);
});
test("phone numbers normalize country codes for transactional consent", () => {
  assert.equal(e164("(415) 555-0101"),"+14155550101");
  assert.equal(e164("+44 20 7946 0018"),"+442079460018");
  assert.equal(e164("not a phone"),"");
});

test("rolling schedules retain local time and skip blackout dates", async () => {
  const {rollingSlots} = await import("../lib/weekly-sessions");
  const slots = rollingSlots({start:"2026-03-01T17:00:00Z",end:"2026-03-01T18:00:00Z",zone:"America/Los_Angeles",
    today:"2026-03-01",from:"2026-03-01",days:22,cadence:"weekly",blackouts:["2026-03-15"]});
  assert.deepEqual(slots.map(slot=>slot.day),["2026-03-08","2026-03-22"]);
  assert.equal(slots[0].startsAt,"2026-03-08T16:00:00.000Z");
});

test("tour activity windows enforce both early and late booking limits", async () => {
  const {acceptsTourBooking} = await import("../lib/booking-window");
  const activity = {status:"active",data:{booking_cutoff_minutes:90,booking_advance_days:2}};
  const now=Date.parse("2026-12-01T12:00:00Z");
  assert.equal(acceptsTourBooking(activity,"2026-12-01T13:29:59Z",now),false);
  assert.equal(acceptsTourBooking(activity,"2026-12-01T13:30:00Z",now),true);
  assert.equal(acceptsTourBooking(activity,"2026-12-03T12:00:01Z",now),false);
});

test("traveler pricing accepts a mixed party and rejects duplicate tiers",async () => {
  const {travelerLines}=await import("../lib/traveler-pricing");
  const adult="3f8ababd-d76d-48f0-8a3d-00bf19303e83";
  const child="81dd4e2f-b920-4510-955e-a74fcf80ea89";
  assert.equal(travelerLines([adult+":2",child+":1"]).count,3);
  assert.throws(()=>travelerLines([adult+":2",adult+":1"]),/each ticket tier once/);
});

test("Twilio sends a form request and separates accepted, retryable, and unknown results", async (t) => {
  const environment = {
    APP_URL: "https://example.invalid",
    TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32),
    TWILIO_AUTH_TOKEN: "synthetic-webhook-token",
    TWILIO_API_KEY: "SK" + "0".repeat(32),
    TWILIO_API_SECRET: "synthetic-api-secret",
    TWILIO_PHONE_NUMBER: "+14155550120",
  };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const job = {
    id: "54fa5f34-1ccb-47c1-8a91-939f98a43607",
    recipient: "+14155550113",
    body: "A & B. Reply STOP to opt out.",
  };
  assert.throws(() => prepareTwilioSms({ ...job, body: "x".repeat(1601) }), /1,600 characters/);
  const message = prepareTwilioSms(job);
  const sid = "SM" + "1".repeat(32);
  let response: Response | Error = Response.json({ sid, status: "queued" }, { status: 201 });
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.twilio.com/2010-04-01/Accounts/" + environment.TWILIO_ACCOUNT_SID + "/Messages.json");
    assert.equal(init.method, "POST");
    assert.equal(new Headers(init.headers).get("Authorization"),
      "Basic " + Buffer.from(environment.TWILIO_API_KEY + ":" + environment.TWILIO_API_SECRET).toString("base64"));
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(init.body))), {
      From: environment.TWILIO_PHONE_NUMBER,
      To: job.recipient,
      Body: job.body,
      StatusCallback: environment.APP_URL + "/api/webhooks/twilio/status?job=" + job.id,
    });
    if (response instanceof Error) throw response;
    return response;
  });

  assert.deepEqual(await submitTwilioSms(message), { status: "sent", id: sid, error: null });
  response = new Response(null, { status: 429 });
  assert.equal((await submitTwilioSms(message)).status, "retry");
  response = new Response(null, { status: 400 });
  assert.equal((await submitTwilioSms(message)).status, "failed");
  response = new Response(null, { status: 503 });
  assert.equal((await submitTwilioSms(message)).status, "unconfirmed");
  response = new Error("Synthetic connection failure");
  assert.equal((await submitTwilioSms(message)).status, "unconfirmed");
  assert.equal(fetchMock.mock.callCount(), 5);
});

test("Twilio consent uses the verified inbound Message resource time", async (t) => {
  const environment = {
    INTEGRATIONS_MODE: "live",
    TWILIO_ACCOUNT_SID: "AC" + "0".repeat(32),
    TWILIO_AUTH_TOKEN: "synthetic-webhook-token",
    TWILIO_API_KEY: "SK" + "0".repeat(32),
    TWILIO_API_SECRET: "synthetic-api-secret",
    TWILIO_PHONE_NUMBER: "+14155550120",
  };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const message = {
    sid: "SM" + "1".repeat(32),
    account_sid: environment.TWILIO_ACCOUNT_SID,
    direction: "inbound",
    from: "+14155550113",
    to: environment.TWILIO_PHONE_NUMBER,
    date_created: "Sun, 29 Nov 2026 10:25:00 +0000",
  };
  let response = Response.json(message);
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    assert.equal(url, "https://api.twilio.com/2010-04-01/Accounts/" + message.account_sid + "/Messages/" + message.sid + ".json");
    assert.equal(init.method ?? "GET", "GET");
    assert.equal(new Headers(init.headers).get("Authorization"),
      "Basic " + Buffer.from(environment.TWILIO_API_KEY + ":" + environment.TWILIO_API_SECRET).toString("base64"));
    return response;
  });

  assert.equal(await twilioInboundMessageTime(message.sid, message.from), "2026-11-29T10:25:00.000Z");
  response = Response.json({ ...message, to: "+14155550121" });
  assert.equal(await twilioInboundMessageTime(message.sid, message.from), null);
  response = Response.json({ ...message, date_created: null });
  assert.equal(await twilioInboundMessageTime(message.sid, message.from), null);
  response = new Response(null, { status: 503 });
  assert.equal(await twilioInboundMessageTime(message.sid, message.from), null);
});
