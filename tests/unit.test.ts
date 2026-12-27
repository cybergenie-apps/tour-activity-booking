import { prepareTwilioSms, submitTwilioSms, twilioInboundMessageTime } from "../lib/twilio";
import assert from "node:assert/strict";
import test from "node:test";
import { definition } from "../lib/definition";
import { canView, type AppDefinition, type AppRecord, type Entity, type Profile } from "../lib/model";
import { allowedPayments } from "../lib/payment-rules";
import { csvCell, readCsv } from "../lib/csv";
import { e164, localInput, moneyCents, normalizeDraft, toInstant, totalAmount } from "../lib/validation";

const app:AppDefinition = definition;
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
test("assigned team locations limit record access while global roles keep their scope", () => {
  const manager:Profile = {
    id:"manager",name:"Demo manager",role:"manager",location_id:"north",customer_id:null,active:true,
  };
  const booking:AppRecord = {
    id:"local-booking",kind:"reservation",title:"Local booking",status:"confirmed",data:{},
    customer_id:null,location_id:"north",assignee_id:"vendor",parent_id:null,starts_at:null,ends_at:null,
    hold_until:null,amount_cents:0,version:1,guest_authority:1,created_at:"",updated_at:"",
  };
  const otherLocation = {...booking,id:"other-booking",location_id:"south"};
  const ownLocation = {...booking,id:"north",kind:"location",location_id:null};
  const vendor = {...manager,id:"vendor",role:"vendor" as const};

  assert.ok(canView(manager,booking));
  assert.ok(canView(manager,ownLocation));
  assert.equal(canView(manager,otherLocation),false);
  assert.equal(canView(manager,{...ownLocation,id:"south",location_id:"north"}),false);
  assert.equal(canView(manager,{...booking,location_id:null}),false);
  assert.ok(canView({...manager,location_id:null},otherLocation));
  assert.ok(canView({...manager,role:"owner"},otherLocation));
  assert.equal(canView({...manager,role:"staff"},otherLocation),false);
  assert.ok(canView(vendor,booking));
  assert.equal(canView(vendor,{...booking,assignee_id:null}),false);
  assert.equal(canView(vendor,otherLocation),false);
  assert.ok(canView({...vendor,location_id:null},otherLocation));
  const guest:Profile = {...manager,role:"customer",customer_id:"guest"};
  assert.ok(canView(guest,{...booking,customer_id:"guest"}));
  assert.equal(canView(guest,{...otherLocation,customer_id:"guest"}),false);
  assert.ok(canView({...guest,location_id:null},{...otherLocation,customer_id:"guest"}));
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
  const booking = {status:"pending",amount_cents:5000,hold_until:null,data:{booking_deposit:8000,paid_cents:2000}};
  const reservation = app.entities.find(({key})=>key==="reservation")!;
  assert.deepEqual(allowedPayments(reservation,booking).map(({purpose,amount})=>({purpose,amount})),[{purpose:"deposit",amount:3000}]);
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

test("public reservations validate ticket and add-on counts before looking up options",async () => {
  const {intakeSchema}=await import("../lib/validation");
  const id="3f8ababd-d76d-48f0-8a3d-00bf19303e83";
  const other="81dd4e2f-b920-4510-955e-a74fcf80ea89";
  const request={requestId:id,mode:"reservation",name:"Synthetic traveler",email:"traveler@example.test"};
  for (const data of [
    {tier_lines:[id+":2",id.toUpperCase()+":1"]},
    {tier_lines:[id+":49",other+":2"]},
    {tier_lines:[id+":51"]},
    {addons:[id,id.toUpperCase()]},
    {quantity:51},
  ]) assert.equal(intakeSchema.safeParse({...request,data}).success,false);
  assert.deepEqual(intakeSchema.parse({...request,data:{tier_lines:[id.toUpperCase()+":2"],addons:[other]}}).data,
    {tier_lines:[id+":2"],addons:[other]});
});

test("public discovery requires production opt-in and a public HTTPS origin",async () => {
  const {searchOrigin}=await import("../lib/public-search");
  const enabled={PUBLIC_INDEXING:"enabled",NODE_ENV:"production",APP_URL:"https://catalog.example.com"};
  assert.equal(searchOrigin(enabled),"https://catalog.example.com");
  assert.equal(searchOrigin({...enabled,VERCEL_ENV:"production"}),"https://catalog.example.com");
  for (const overrides of [
    {PUBLIC_INDEXING:"disabled"},{NODE_ENV:"development"},{VERCEL_ENV:"preview"},{INTEGRATIONS_MODE:"demo"},
    {APP_URL:"http://catalog.example.com"},{APP_URL:"https://127.0.0.1"},{APP_URL:"https://[::1]"},
    {APP_URL:"https://demo.localhost"},{APP_URL:"https://catalog.example.com/path"},
  ]) assert.equal(searchOrigin({...enabled,...overrides}),null);
});

test("a widget configuration failure denies framing",async t => {
  const serviceKey=process.env.SUPABASE_SERVICE_ROLE_KEY;
  delete process.env.SUPABASE_SERVICE_ROLE_KEY;
  t.after(()=>{
    if(serviceKey!==undefined) process.env.SUPABASE_SERVICE_ROLE_KEY=serviceKey;
  });
  const {GET}=await import("../app/embed/route");
  const response=await GET(new Request("https://catalog.example.com/embed?location=3f8ababd-d76d-48f0-8a3d-00bf19303e83"));
  assert.equal(response.status,503);
  assert.equal(response.headers.get("content-security-policy"),"frame-ancestors 'none'");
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
