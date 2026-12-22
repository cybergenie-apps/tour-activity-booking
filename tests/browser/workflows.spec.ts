import { test, expect, type Page } from "@playwright/test";
import { readFileSync, mkdirSync } from "node:fs";
import { createHmac, randomUUID } from "node:crypto";
import { definition } from "../../lib/definition";
import type { AppRecord } from "../../lib/model";
import { localInput } from "../../lib/validation";

const fixture = JSON.parse(readFileSync("artifacts/demo.json","utf8")) as {
  ids:Record<string,string>;vendor:string;ownerEmail:string;vendorEmail:string;guestEmail:string;
  otherEmail:string;managerEmail:string;password:string;unusedAt:string;unusedEnd:string;
};
const zone = "America/Los_Angeles";
const dialog = (page:Page) => page.getByRole("dialog");
const uniqueEmail = (prefix:string) => prefix+"-"+randomUUID().slice(0,8)+"@example.test";

const testWithGuest = test.extend<{guest:Page}>({
  guest: async ({browser,baseURL},runWithGuest) => {
    const page = await browser.newPage({baseURL,viewport:{width:1360,height:940}});
    try { await runWithGuest(page); }
    finally { await page.close(); }
  },
});

async function signIn(page:Page,email=fixture.ownerEmail) {
  await page.goto("/sign-in");
  await page.getByLabel("Email",{exact:true}).fill(email);
  await page.getByLabel("Password",{exact:true}).fill(fixture.password);
  await page.getByRole("button",{name:"Sign in",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Overview",exact:true})).toBeVisible({timeout:30000});
}
async function contact(page:Page,name:string,email:string) {
  await page.getByLabel("Name",{exact:true}).fill(name);
  await page.getByLabel("Email",{exact:true}).fill(email);
}
async function save(page:Page,button:string) {
  const request = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/record" &&
    response.request().method() === "POST");
  await dialog(page).getByRole("button",{name:button,exact:true}).click();
  const response = await request;
  expect(response.ok(),await response.text()).toBeTruthy();
  return await response.json() as AppRecord;
}
async function chooseRow(page:Page,type:string,title:string) {
  await page.getByTestId("nav-"+type).click();
  await page.locator(".table-record").filter({hasText:title}).click();
  await expect(dialog(page).getByRole("heading",{name:title,exact:true})).toBeVisible();
}
async function openLink(page:Page) {
  await dialog(page).getByRole("button",{name:"Customer tools",exact:true}).click();
  await dialog(page).getByRole("button",{name:"Create customer link",exact:true}).click();
  await expect(dialog(page).getByRole("link",{name:"Open customer link"})).toBeVisible();
  return await dialog(page).getByLabel("Customer link",{exact:true}).inputValue();
}
async function accept(page:Page,button:string) {
  await page.getByRole("button",{name:button,exact:true}).click();
  await page.getByLabel("Full name",{exact:true}).fill("Avery Test Guest");
  await page.getByLabel("I agree to the terms shown above.").check();
  await page.getByRole("button",{name:"Confirm acceptance",exact:true}).click();
  await expect(page.getByText("Accepted by Avery Test Guest.")).toBeVisible();
}
async function pay(page:Page,button:RegExp) {
  await page.getByRole("button",{name:button}).click();
  await expect(page.getByRole("heading",{name:"Local test checkout"})).toBeVisible();
  await page.getByRole("button",{name:"Complete test payment",exact:true}).click();
  await expect(page.getByText("Test payment recorded. No money was collected.")).toBeVisible();
}
function timeFields(page:Page) {
  return Promise.all([
    dialog(page).getByLabel("Starts at",{exact:true}).fill(localInput(fixture.unusedAt,zone)),
    dialog(page).getByLabel("Ends at",{exact:true}).fill(localInput(fixture.unusedEnd,zone)),
  ]);
}

test("operator workspace and public flow render on desktop and mobile",async ({page}) => {
  mkdirSync("artifacts",{recursive:true});
  const consoleErrors:string[]=[];
  page.on("pageerror",(error)=>consoleErrors.push(error.message));
  await page.goto("/");
  await expect(page.getByRole("heading",{name:definition.headline})).toBeVisible();
  await signIn(page);
  await expect(page.getByRole("navigation",{name:"Workspace navigation"})).toBeVisible();
  await page.screenshot({path:"artifacts/desktop-workspace.png",fullPage:true});
  await page.setViewportSize({width:390,height:844});
  await expect(page.getByRole("button",{name:"Open navigation"})).toBeVisible();
  await page.getByRole("button",{name:"Open navigation"}).click();
  await expect(page.getByRole("navigation",{name:"Workspace navigation"})).toBeVisible();
  await page.getByRole("navigation",{name:"Workspace navigation"}).getByRole("button",{name:"Overview",exact:true}).click();
  expect(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth)).toBeTruthy();
  await page.screenshot({path:"artifacts/mobile-workspace.png",fullPage:true});
  await page.goto("/request");
  await expect(page.getByRole("heading",{name:definition.intake[0].label,exact:true})).toBeVisible();
  if (definition.intake[0] && "catalog" in definition.intake[0]) {
    await expect(page.getByText("Loading availability…")).toHaveCount(0,{timeout:30000});
  }
  await page.screenshot({path:"artifacts/mobile-request.png",fullPage:true});
  expect(consoleErrors).toEqual([]);
});

test("basic CSV preview, repeatable imports, and export through operator API",async ({page}) => {
  await signIn(page);
  const csv = 'import_key,title,email,notes\nfixture_csv,"Import QA Contact",import-qa@example.test,"Test, with punctuation"';
  const preview = await page.request.post("/api/import",{data:{kind:"customer",csv,preview:true}});
  expect(preview.ok(),await preview.text()).toBeTruthy();
  const rows = await preview.json();
  expect(["ready","already imported"]).toContain(rows[0].status);
  await page.request.post("/api/import",{data:{kind:"customer",csv,preview:false}});
  const repeated = await page.request.post("/api/import",{data:{kind:"customer",csv,preview:false}});
  expect((await repeated.json())[0].status).toBe("already imported");
  const result = await page.request.get("/api/export?kind=customer");
  expect(result.ok()).toBeTruthy();
  expect(await result.text()).toContain("Import QA Contact");
});

test("a manager with an assigned location works within that location",async ({page})=>{
  await signIn(page,fixture.managerEmail);
  const workspace=await page.request.get("/api/workspace");
  expect(workspace.ok()).toBeTruthy();
  const {records}=await workspace.json() as {records:AppRecord[]};
  expect(records.some(row=>row.id===fixture.ids.site)).toBeTruthy();
  expect(records.every(row=>row.id===fixture.ids.site||row.location_id===fixture.ids.site)).toBeTruthy();
  expect((await page.request.get("/api/record?id="+fixture.ids.remoteBooking)).status()).toBe(404);
  expect((await page.request.get("/api/tour/report-record?id="+fixture.ids.remote)).status()).toBe(404);
  const csv=await page.request.get("/api/export?kind=location");
  expect(csv.ok()).toBeTruthy();
  expect(await csv.text()).not.toContain("North location");
  const dates="from="+new Date(Date.now()-86400000).toISOString().slice(0,10)+"&through="+new Date(Date.now()+60*86400000).toISOString().slice(0,10);
  for(const location of ["","&location="+fixture.ids.site]) {
    const report=await page.request.get("/api/business-report?"+dates+location);
    expect(report.ok()).toBeTruthy();
    const {rows}=await report.json() as {rows:{record_id:string}[]};
    expect(rows.some(row=>row.record_id===fixture.ids.sharedBooking)).toBeTruthy();
    expect(rows.some(row=>row.record_id===fixture.ids.remoteBooking)).toBeFalsy();
  }
  expect((await page.request.post("/api/outbox/run",{data:{}})).status()).toBe(403);
  expect((await page.request.get("/api/business-report?"+dates+"&location="+fixture.ids.remote)).status()).toBe(403);
  expect((await page.request.post("/api/record",{data:{id:fixture.ids.remote,kind:"location",title:"Remote edit",version:1}})).status()).toBe(404);
  expect((await page.request.post("/api/team",{data:{name:"Synthetic staff",email:uniqueEmail("team"),role:"staff",location:fixture.ids.remote}})).status()).toBe(403);
  expect((await page.request.post("/api/record",{data:{kind:"schedule_rule",title:"Installation schedule",status:"active",data:{source:fixture.ids.sharedGlobal}}})).status()).toBe(403);
  expect((await page.request.post("/api/payments/offline",{data:{id:fixture.ids.remoteBooking,request:randomUUID(),amount:"1",tender:"cash",received:"2026-12-01",reference:"Demo"}})).status()).toBe(404);
  const localReceipt=await page.request.post("/api/payments/offline",{data:{id:fixture.ids.sharedBooking,request:randomUUID(),amount:"1",tender:"cash",received:"2026-12-01",reference:"Demo"}});
  expect(localReceipt.ok(),await localReceipt.text()).toBeTruthy();
  const saved=await page.request.post("/api/record",{data:{kind:"resource",title:"Local test equipment",data:{capacity:2,type:"Equipment"}}});
  expect(saved.status(),await saved.text()).toBe(201);
  expect((await saved.json() as AppRecord).location_id).toBe(fixture.ids.site);
  await signIn(page);
  const started=await page.request.post("/api/payments/start",{data:{id:fixture.ids.remoteBooking,purpose:"booking"}});
  expect(started.ok(),await started.text()).toBeTruthy();
  const {payment}=await started.json();
  expect((await page.request.post("/api/payments/demo",{data:{id:fixture.ids.remoteBooking,payment}})).ok()).toBeTruthy();
  await signIn(page,fixture.managerEmail);
  expect((await page.request.post("/api/payments/refund",{data:{id:fixture.ids.remoteBooking,payment}})).status()).toBe(404);
  await signIn(page);
  const remote=await (await page.request.get("/api/record?id="+fixture.ids.remoteBooking)).json();
  expect(remote.payments.find((row:{id:string})=>row.id===payment).refunded).toBe(0);
});

test("guest move options and shared activity prices follow the departure location",async ({page})=>{
  await signIn(page,fixture.managerEmail);
  const tier=await page.request.post("/api/record",{data:{kind:"ticket_tier",title:"Local excursion tier",status:"active",
    data:{activity:fixture.ids.sharedActivity,amount:"15",public:true}}});
  expect(tier.ok(),await tier.text()).toBeTruthy();
  const option=await tier.json() as AppRecord;
  await signIn(page,fixture.guestEmail);
  const result=await page.request.get("/api/tour/guest/move?id="+fixture.ids.sharedBooking);
  expect(result.ok(),await result.text()).toBeTruthy();
  const options=await result.json() as {id:string}[];
  expect(options.map(row=>row.id)).toContain(fixture.ids.sharedLocalNext);
  expect(options.map(row=>row.id)).not.toContain(fixture.ids.sharedRemote);
  await page.goto("/request?offer="+fixture.ids.sharedRemote);
  await expect(page.getByRole("radio",{name:/Shared excursion north/})).toBeChecked();
  await expect(page.getByLabel(/Local excursion tier/)).toHaveCount(0);
  const denied=await page.request.post("/api/intake",{data:{requestId:randomUUID(),mode:"reservation",offer:fixture.ids.sharedRemote,
    name:"Sample guest",email:uniqueEmail("tier"),data:{quantity:1,tier_lines:[option.id+":1"]}}});
  expect(denied.status()).toBe(409);
  expect((await denied.json()).code).toBe("OFFER");
  await page.goto("/request?offer="+fixture.ids.sharedLocalNext);
  await expect(page.getByLabel(/Local excursion tier/)).toBeVisible();
});

testWithGuest("category workflow from public form to a persisted outcome",async ({page,guest}) => {
  const email = uniqueEmail("public");
  const slug:string = definition.slug;
  if (slug === "venue-booking") {
    await guest.goto("/request?mode=inquiry");
    await contact(guest,"Avery Event",email);
    await guest.getByLabel("Starts at",{exact:true}).fill(localInput(fixture.unusedAt,zone));
    await guest.getByLabel("Ends at",{exact:true}).fill(localInput(fixture.unusedEnd,zone));
    await guest.getByLabel("Occasion",{exact:true}).fill("Team appreciation");
    await guest.getByRole("button",{name:"Send inquiry",exact:true}).click();
    await expect(guest).toHaveURL(/\/portal\//);
    await expect(guest.getByRole("heading",{name:"Inquiry from Avery Event"})).toBeVisible();

    await signIn(page);
    await chooseRow(page,"inquiry","Inquiry from Avery Event");
    await dialog(page).getByRole("button",{name:"Create event from inquiry",exact:false}).click();
    await dialog(page).getByLabel("Name",{exact:true}).fill("Avery private dinner");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("proposed");
    await dialog(page).getByLabel("Garden Room",{exact:true}).check();
    await dialog(page).getByLabel("Total",{exact:true}).fill("1600");
    await dialog(page).getByLabel("Deposit",{exact:true}).fill("350");
    await dialog(page).getByLabel("Proposal and contract terms",{exact:true}).fill("Please confirm the date and deposit.");
    const event = await save(page,"Create event");
    await guest.goto(await openLink(page));
    await accept(guest,"Accept proposal");
    await pay(guest,/^Pay deposit/);
    await page.goto("/workspace?record="+event.id);
    await expect(dialog(page).getByLabel("Status",{exact:true})).toHaveValue("accepted");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("confirmed");
    const outcome = await save(page,"Save changes");
    expect(outcome.status).toBe("confirmed");
    expect(outcome.data.paid_cents).toBe(35000);
    await page.goto("/workspace/print?id="+event.id);
    await expect(page.getByRole("heading",{name:"Avery private dinner"})).toBeVisible();
    await expect(page.getByText(/Banquet event order/)).toBeVisible();
    return;
  }
  if (slug === "home-service-ops") {
    await guest.goto("/request?mode=request");
    await contact(guest,"Avery Home",email);
    await guest.getByLabel("Service address",{exact:true}).fill("77 Demo Service Lane");
    await guest.getByLabel("What needs to be done",{exact:true}).fill("Inspect the filter and thermostat.");
    await guest.getByRole("button",{name:"Send request",exact:true}).click();
    await expect(guest).toHaveURL(/\/portal\//);
    await signIn(page);
    await chooseRow(page,"request","Service request from Avery Home");
    await dialog(page).getByRole("button",{name:"Draft an estimate",exact:true}).click();
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("sent");
    await dialog(page).getByLabel("Total",{exact:true}).fill("140");
    const estimate = await save(page,"Create estimate");
    await guest.goto(await openLink(page));
    await accept(guest,"Accept estimate");
    await page.goto("/workspace?record="+estimate.id);
    await dialog(page).getByRole("button",{name:"Schedule a job",exact:true}).click();
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("scheduled");
    await dialog(page).getByLabel("Riley Chen",{exact:true}).check();
    await timeFields(page);
    const job = await save(page,"Create job");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("completed");
    await dialog(page).getByLabel("Work performed",{exact:true}).fill("Replaced filter and verified thermostat.");
    await save(page,"Save changes");
    await dialog(page).getByRole("button",{name:"Create invoice",exact:true}).click();
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("open");
    const invoice = await save(page,"Create invoice");
    expect(invoice.parent_id).toBe(job.id);
    await guest.goto(await openLink(page));
    await pay(guest,/^Pay invoice/);
    await expect(guest.getByRole("main").getByText("Paid",{exact:true}).first()).toBeVisible();
    return;
  }
  if (slug === "tenant-maintenance") {
    await guest.goto("/request");
    await guest.getByRole("radio",{name:/Suite 204/}).check();
    await contact(guest,"Avery Tenant",email);
    await guest.getByLabel("What needs attention",{exact:true}).fill("The door won’t latch.");
    await guest.getByLabel("Photo (optional)",{exact:true}).setInputFiles("public/cyber-genie.png");
    await guest.getByRole("button",{name:"Submit maintenance request",exact:true}).click();
    await expect(guest).toHaveURL(/\/portal\//);
    const portal = guest.url();
    const title = "Maintenance request · Suite 204 · Executive office";
    await signIn(page);
    await chooseRow(page,"ticket",title);
    await dialog(page).getByRole("button",{name:"Activity",exact:true}).click();
    await expect(dialog(page).getByRole("link",{name:"cyber-genie.png"})).toBeVisible();
    await dialog(page).getByRole("button",{name:"Details",exact:true}).click();
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("triaged");
    await save(page,"Save changes");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("awaiting_approval");
    await dialog(page).getByLabel("Requested approval amount",{exact:true}).fill("95");
    await save(page,"Save changes");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("approved");
    await save(page,"Save changes");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("scheduled");
    await dialog(page).getByLabel("Assigned team member",{exact:true}).selectOption({label:"Sam Rivera"});
    await timeFields(page);
    const ticket = await save(page,"Save changes");
    const vendorContext = await page.context().browser()!.newContext({baseURL:process.env.APP_URL});
    const vendor = await vendorContext.newPage();
    try {
      await signIn(vendor,fixture.vendorEmail);
      const denied = await vendor.request.get("/api/record?id="+fixture.ids.otherRecord);
      expect(denied.status()).toBe(404);
      await vendor.goto("/workspace?record="+ticket.id);
      await dialog(vendor).getByLabel("Status",{exact:true}).selectOption("completed");
      await dialog(vendor).getByLabel("Work completed",{exact:true}).fill("Door closer adjusted.");
      const done = await save(vendor,"Save changes");
      expect(done.data.internal_notes).toBeUndefined();
    } finally { await vendorContext.close(); }
    await guest.goto(portal);
    await expect(guest.getByText("Door closer adjusted.",{exact:true})).toBeVisible();
    return;
  }
  if (slug === "tour-booking") {
    await guest.goto("/request");
    const finalSpot = guest.getByRole("radio",{name:/Evening Harbor Kayak.*1 spot left/});
    await finalSpot.check();
    await expect(guest.getByLabel("Guests",{exact:true})).toHaveAttribute("max","1");
    await contact(guest,"Avery Kayaker",email);
    await guest.getByRole("button",{name:"Reserve places",exact:true}).click();
    await expect(guest).toHaveURL(/\/portal\//);
    const waiverToken=new URL(guest.url()).pathname.split("/").at(-1)!;
    const staleWaiver=await guest.request.post("/api/tour/waiver",{data:{token:waiverToken,position:1,
      participant:"Synthetic participant",signer:"Synthetic signer",agree:true,revision:"0".repeat(64)}});
    expect(staleWaiver.status()).toBe(409);
    await guest.getByRole("button",{name:"Sign waiver 1",exact:true}).click();
    await guest.screenshot({path:"artifacts/guest-waiver.png",animations:"disabled",fullPage:true});
    await guest.getByLabel("Participant 1 name",{exact:true}).fill("Avery Kayaker");
    await guest.getByLabel("Your full name",{exact:true}).fill("Avery Kayaker");
    await guest.getByLabel(/I agree to the waiver above/).check();
    await guest.getByRole("button",{name:"Submit waiver",exact:true}).click();
    await expect(guest.getByText("Waiver signed.",{exact:true})).toBeVisible();
    await pay(guest,/^Pay for booking/);
    await guest.screenshot({path:"artifacts/confirmed-booking.png",animations:"disabled",fullPage:true});
    const unavailable = await guest.request.post("/api/intake",{data:{requestId:randomUUID(),mode:"reservation",
      offer:fixture.ids.offer, name:"Competing guest",email:uniqueEmail("competition"),data:{quantity:1}}});
    expect(unavailable.status()).toBe(409);
    expect((await unavailable.json()).code).toBe("CAPACITY");
    await guest.goto("/request");
    await expect(guest.getByRole("radio",{name:/Evening Harbor Kayak.*Sold out/})).toBeDisabled();
    await expect(guest.getByRole("radio",{name:/Weekend Harbor Kayak/})).toBeEnabled();
    await guest.screenshot({path:"artifacts/departure-availability.png",animations:"disabled",fullPage:true});
    await signIn(page);
    await chooseRow(page,"reservation","Booking · Evening Harbor Kayak");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("checked_in");
    const booking = await save(page,"Save changes");
    expect(booking.status).toBe("checked_in");
    await page.goto("/workspace/print?id="+fixture.ids.offer);
    await expect(page.getByRole("heading",{name:"Guest manifest"})).toBeVisible();
    await expect(page.getByText("1. Avery Kayaker · Signed by Avery Kayaker",{exact:true})).toBeVisible();
    await page.screenshot({path:"artifacts/guest-manifest.png",animations:"disabled",fullPage:true});
    return;
  }
  if (slug === "studio-booking") {
    await guest.goto("/request?mode=plan");
    await guest.getByRole("radio",{name:/Foundations Membership/}).check();
    await contact(guest,"Avery Member",email);
    await guest.getByRole("button",{name:"Choose this plan",exact:true}).click();
    await expect(guest).toHaveURL(/\/portal\//);
    await pay(guest,/^Buy membership or pack/);
    await guest.getByRole("link",{name:"Book with this pass",exact:true}).click();
    await guest.getByRole("radio",{name:/Evening Flow/}).check();
    await contact(guest,"Avery Member",email);
    await guest.getByRole("button",{name:"Request a spot",exact:true}).click();
    await expect(guest.getByText(/on the waitlist/)).toBeVisible();
    await signIn(page);
    await chooseRow(page,"enrollment","Existing Evening Flow enrollment");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("cancelled");
    await save(page,"Save changes");
    await dialog(page).getByRole("button",{name:"Close record",exact:true}).click();
    await chooseRow(page,"enrollment","Enrollment · Evening Flow");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("reserved");
    const reserved = await save(page,"Save changes");
    await dialog(page).getByLabel("Status",{exact:true}).selectOption("checked_in");
    await save(page,"Save changes");
    await page.goto("/workspace?record="+reserved.data.pass);
    await expect(dialog(page).getByText(/1 class credits used.*4 remaining/)).toBeVisible();
    return;
  }
  throw new Error("Unknown application workflow");
});

test("regular pages and the widget enforce their respective framing policies",async ({page})=>{
  const {admin,must}=await import("../../lib/database");
  const db=admin();
  const site=must(await db.from("app_records").select("data").eq("id",fixture.ids.site).single())!;
  const origin="https://approved-widget.example.test";
  try {
    must(await db.from("app_records").update({data:{...site.data,embed_origins:origin}}).eq("id",fixture.ids.site));
    for(const path of ["/","/trips","/sign-in","/request"]) {
      const response=await page.request.get(path);
      expect(response.headers()["content-security-policy"]).toContain("frame-ancestors 'none'");
      expect(response.headers()["x-frame-options"]).toBe("DENY");
    }
    const widget=await page.request.get("/embed?location="+fixture.ids.site);
    expect(widget.ok()).toBeTruthy();
    expect(widget.headers()["content-security-policy"]).toContain("frame-ancestors "+origin);
    expect(widget.headers()["x-frame-options"]).toBeUndefined();
    expect(widget.headers()["x-robots-tag"]).toContain("noindex");
  }finally{must(await db.from("app_records").update({data:site.data}).eq("id",fixture.ids.site));}
});

test("signed webhook boundary and local outbox reject unauthorized calls",async ({page}) => {
  const badPayment = await page.request.post("/api/webhooks/stripe",{data:{id:"fixture"}});
  expect(badPayment.status()).toBe(400);
  const badText = await page.request.post("/api/webhooks/twilio/sms",{form:{MessageSid:"fixture"}});
  expect(badText.status()).toBe(400);
  expect((await page.request.get("/api/cron")).status()).toBe(401);
  await signIn(page);
  const processed = await page.request.post("/api/outbox/run",{data:{}});
  expect(processed.ok(),await processed.text()).toBeTruthy();
  expect((await processed.json()).claimed).toBeGreaterThan(0);
});


test("tour scheduling and reminders have operator controls",async ({page}) => {
  await signIn(page);
  await page.getByTestId("nav-schedule_rule").click();
  await expect(page.getByRole("heading",{name:"Schedule rules",exact:true})).toBeVisible();
  await page.getByRole("button",{name:"New schedule rule"}).click();
  await expect(dialog(page).getByLabel("Blackout dates",{exact:true})).toBeVisible();
  await expect(dialog(page).getByLabel("Repeat",{exact:true})).toHaveValue("Weekly");
  await expect(dialog(page).getByLabel("Repeat",{exact:true}).getByRole("option",{name:"Monthly"})).toHaveCount(1);
  await page.screenshot({path:"artifacts/tour-schedule-rule.png",fullPage:true});
});

test("staff can run and export an operational report",async ({page})=>{
  await signIn(page);
  await page.getByRole("navigation",{name:"Workspace navigation"}).getByRole("button",{name:"Reports",exact:true}).click();
  const start=new Date(Date.now()-86400000).toISOString().slice(0,10);
  const through=new Date(Date.now()+30*86400000).toISOString().slice(0,10);
  await page.getByLabel("From",{exact:true}).fill(start);
  await page.getByLabel("Through",{exact:true}).fill(through);
  const response=page.waitForResponse(row=>new URL(row.url()).pathname==="/api/business-report");
  await page.getByRole("button",{name:"Run report",exact:true}).click();
  const result=await response;
  expect(result.ok(),await result.text()).toBeTruthy();
  const report=await result.json() as {metrics:{label:string;value:number}[]};
  expect(report.metrics.length).toBeGreaterThan(1);
  await expect(page.getByText(report.metrics[0].label,{exact:true})).toBeVisible();
  const download=page.waitForEvent("download");
  await page.getByRole("button",{name:"Download CSV",exact:true}).click();
  expect((await download).suggestedFilename()).toBe("business-report.csv");
  await page.screenshot({path:"artifacts/operations-report.png",animations:"disabled",fullPage:true});
});

testWithGuest("a consented deposit and one signed automatic balance settle exactly once",async ({page,guest})=>{
  const { admin }=await import("../../lib/database");
  const db=admin();
  if(!["127.0.0.1","localhost"].includes(new URL(process.env.NEXT_PUBLIC_SUPABASE_URL??"").hostname))
    throw new Error("This payment test requires disposable local Supabase.");
  await signIn(page);
  const records=(await (await page.request.get("/api/workspace")).json()).records as AppRecord[];
  const activity=records.find(row=>row.id===fixture.ids.activity)!;
  const updated=await page.request.post("/api/record",{data:{id:activity.id,kind:activity.kind,title:activity.title,version:activity.version,
    data:{destination:"Harbor",itinerary:"Waterfront briefing\nGuided paddle\nReturn to the launch gate.",
      deposit_percent:25,payment_days:25,allow_pay_later:true,auto_charge_balance:true}}});
  expect(updated.ok(),await updated.text()).toBeTruthy();
  await guest.goto("/trips?destination=Harbor&type=Tour");
  await expect(guest.getByRole("link",{name:activity.title,exact:true})).toBeVisible();
  await guest.screenshot({path:"artifacts/tour-discovery.png",animations:"disabled",fullPage:true});
  const booking=await guest.request.post("/api/intake",{data:{requestId:randomUUID(),mode:"reservation",offer:fixture.ids.primary,
    name:"Avery Scheduled Balance",email:uniqueEmail("balance"),data:{quantity:1}}});
  expect(booking.ok(),await booking.text()).toBeTruthy();
  const {id,portal}=await booking.json();
  await guest.goto(portal);
  await expect(guest.getByRole("checkbox",{name:/automatic balance payment/})).toBeVisible();
  await guest.screenshot({path:"artifacts/tour-balance.png",animations:"disabled",fullPage:true});
  const balanceToken=portal.split("/").at(-1);
  const view=await (await guest.request.get("/api/portal?token="+balanceToken)).json();
  const stale=await guest.request.post("/api/payments/start",{data:{token:balanceToken,purpose:"deposit",saveMethod:true,
    consent:{...view.autoBalance,amount:view.autoBalance.amount+1}}});
  expect(stale.status()).toBe(409);
  expect((await db.from("app_payments").select("id").eq("record_id",id)).data).toEqual([]);
  await guest.getByRole("checkbox",{name:/automatic balance payment/}).check();
  await pay(guest,/^Pay booking deposit/);
  const authority=await db.from("app_tour_balance_authority").update({state:"ready",provider_customer:"cus_synthetic",provider_method:"pm_synthetic"})
    .eq("reservation_id",id).eq("state","awaiting_deposit").select("reservation_id").single();
  expect(authority.error).toBeNull();
  const claims=await Promise.all([1,2].map(()=>db.rpc("app_claim_tour_auto_balances",{p_limit:5})));
  for(const claim of claims)expect(claim.error).toBeNull();
  const charged=claims.flatMap(claim=>claim.data??[]);
  expect(charged).toHaveLength(1);
  const payment=charged[0];
  const timestamp=Math.floor(Date.now()/1000);
  const raw=JSON.stringify({id:"evt_local_tour_"+randomUUID(),type:"payment_intent.succeeded",created:timestamp,data:{object:{
    id:"pi_synthetic_balance",amount_received:payment.amount,currency:"usd",
    metadata:{record_id:id,payment_id:payment.charge_id,automatic_balance:"true"},
  }}});
  const signature="t="+timestamp+",v1="+createHmac("sha256",process.env.STRIPE_WEBHOOK_SECRET!).update(timestamp+"."+raw).digest("hex");
  for(const status of ["paid","duplicate"]) {
    const event=await guest.request.post("/api/webhooks/stripe",{data:raw,headers:{"stripe-signature":signature}});
    expect(event.ok(),await event.text()).toBeTruthy();
    expect((await event.json()).status).toBe(status);
  }
  const state=await db.from("app_records").select("amount_cents,data").eq("id",id).single();
  expect(state.data?.data.paid_cents).toBe(state.data?.amount_cents);
});

testWithGuest("a mixed party respects availability and verified or approved pay-later bookings",async ({page,guest})=>{
  await signIn(page);
  async function make(kind:string,title:string,data:Record<string,unknown>,status:string) {
    const response=await page.request.post("/api/record",{data:{kind,title,data,status}});
    expect(response.ok(),await response.text()).toBeTruthy();
    return await response.json() as AppRecord;
  }
  const tour=await make("activity","Synthetic group tour",{location:fixture.ids.site,type:"Tour",public:true,allow_pay_later:true},"active");
  const departure=await make("departure","Synthetic group departure",{activity:tour.id,location:fixture.ids.site,
    starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,capacity:8,amount:"45",public:true},"open");
  const adult=await make("ticket_tier","Adult",{activity:tour.id,amount:"40",public:true},"active");
  const youth=await make("ticket_tier","Youth",{activity:tour.id,amount:"22",public:true},"active");
  await make("coupon","One group promotion",{activity:tour.id,code:"ONESALE",percent:10,redemption_cap:1},"active");
  await guest.route("**/api/public*",route=>route.fulfill({status:503,json:{error:"Temporary synthetic availability error"}}));
  await guest.goto("/request?offer="+departure.id);
  await contact(guest,"Avery Tour Group",uniqueEmail("retry"));
  await expect(guest.getByRole("button",{name:"Retry availability"})).toBeVisible();
  await guest.unroute("**/api/public*");
  await guest.getByRole("button",{name:"Retry availability"}).click();
  await expect(guest.getByLabel("Name",{exact:true})).toHaveValue("Avery Tour Group");
  await guest.getByLabel(/Adult.*40/).fill("8");
  await guest.getByLabel(/Youth.*22/).fill("1");
  await expect(guest.getByLabel("Guests (total)",{exact:true})).toHaveValue("9");
  await expect(guest.getByRole("button",{name:"Reserve places"})).toBeDisabled();
  await guest.getByLabel(/Adult.*40/).fill("2");
  await expect(guest.getByLabel("Guests (total)",{exact:true})).toHaveValue("3");
  await expect(guest.getByRole("button",{name:"Reserve places"})).toBeEnabled();
  const request=(email:string)=>guest.request.post("/api/intake",{data:{mode:"reservation",requestId:randomUUID(),offer:departure.id,
    name:"Avery Tour Group",email,payLater:true,data:{tier_lines:[adult.id+":2",youth.id+":1"],coupon:"ONESALE"}}});
  const anonymous=await request(uniqueEmail("group-request"));
  expect(anonymous.ok(),await anonymous.text()).toBeTruthy();
  expect((await anonymous.json()).status).toBe("requested");
  const {admin,must}=await import("../../lib/database");
  const db=admin();
  expect(must(await db.from("app_allocations").select("record_id").eq("resource_id",departure.id))).toEqual([]);
  await signIn(guest,fixture.guestEmail);
  const attempts=await Promise.all([1,2].map(()=>request(fixture.guestEmail)));
  expect(attempts.map(response=>response.ok()).sort()).toEqual([false,true]);
  const accepted=await attempts.find(response=>response.ok())!.json();
  expect(accepted.status).toBe("confirmed");
  await guest.goto(accepted.portal);
  await expect(guest.getByText("2 × Adult · 1 × Youth",{exact:true})).toBeVisible();
  await expect(guest.getByRole("button",{name:/Pay remaining balance.*91\.80/})).toBeVisible();
});

test("calendar and departures use public inventory math after a shared resource is booked",async ({page})=>{
  await signIn(page);
  async function make(kind:string,title:string,status:string,data:Record<string,unknown>) {
    const response=await page.request.post("/api/record",{data:{kind,title,status,data}});
    expect(response.ok(),await response.text()).toBeTruthy();
    return await response.json() as AppRecord;
  }
  const location=fixture.ids.site;
  const activity=await make("activity","Bay paddle series","active",{location,type:"Tour",public:true});
  const boat=await make("resource","Shared two-seat boat","active",{location,type:"Equipment",capacity:2});
  const time={starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd};
  const data={...time,location,activity:activity.id,resources:[boat.id],capacity:4,amount:"25",public:true};
  const first=await make("departure","Bay morning paddle","open",data);
  const second=await make("departure","Bay photo tour","open",data);
  const available=async ()=>{
    const response=await page.request.get("/api/public");
    expect(response.ok(),await response.text()).toBeTruthy();
    return (await response.json()).catalog.reservation.find((row:{id:string;available:number})=>row.id===second.id)?.available;
  };
  expect(await available()).toBe(2);
  const booking=await make("reservation","Parker family booking","confirmed",{departure:first.id,location,customer:fixture.ids.member,quantity:2});
  expect(await available()).toBe(0);
  await page.reload();
  await page.getByRole("button",{name:"Calendar",exact:true}).click();
  await page.getByRole("button",{name:"Day",exact:true}).click();
  const date=localInput(fixture.unusedAt,zone).slice(0,10);
  await page.getByLabel("Date",{exact:true}).fill(date);
  await page.getByLabel("Departure seats").selectOption("full");
  const secondCard=page.getByRole("button",{name:/Bay photo tour/});
  await expect(secondCard).toContainText("Full");
  await page.screenshot({path:"artifacts/shared-capacity-calendar.png",animations:"disabled",fullPage:true});
  await secondCard.click();
  await expect(dialog(page).getByRole("heading",{name:"Bay photo tour",exact:true})).toBeVisible();
  await dialog(page).getByRole("button",{name:"Close record",exact:true}).click();
  const release=await page.request.post("/api/record",{data:{id:booking.id,kind:"reservation",title:booking.title,version:booking.version,status:"cancelled",data:{}}});
  expect(release.ok(),await release.text()).toBeTruthy();
  expect(await available()).toBe(2);
  await page.getByRole("button",{name:"Refresh seat counts",exact:true}).click();
  await expect(secondCard).toHaveCount(0);
  await page.getByTestId("nav-departure").click();
  await page.getByLabel("From date",{exact:true}).fill(date);
  await page.getByLabel("Through date",{exact:true}).fill(date);
  await page.getByLabel("Activity",{exact:false}).selectOption(activity.id);
  await page.getByLabel("Departure seats").selectOption("open");
  await expect(page.locator(".table-record").filter({hasText:"Bay photo tour"})).toContainText("2 seats left");
});

test("trend totals split booked travel, receipts, and refunds delivered out of order",async ({page})=>{
  const {admin,must}=await import("../../lib/database");
  const db=admin();
  const site=fixture.ids.site;
  const put=async (row:Record<string,unknown>)=>{
    const saved=must(await db.from("app_records").insert(row).select("id").single());
    if(!saved)throw new Error("Synthetic record was not saved.");
    return saved.id as string;
  };
  const day=(offset:number)=>new Date(Date.UTC(2027,3,10+offset,19)).toISOString();
  const activity1=await put({kind:"activity",title:"Cove Paddling",status:"active",location_id:site,data:{destination:"Cove"}});
  const activity2=await put({kind:"activity",title:"Estuary Hike",status:"active",location_id:site,data:{destination:"Estuary"}});
  const slot=async (name:string,activity:string)=>put({kind:"departure",title:name,status:"open",location_id:site,starts_at:day(3),
    ends_at:new Date(Date.parse(day(3))+3600000).toISOString(),data:{activity,capacity:5}});
  const book=async (title:string,parent_id:string,amount_cents:number)=>put({kind:"reservation",title,status:"confirmed",location_id:site,
    parent_id,customer_id:fixture.ids.member,starts_at:day(3),amount_cents,data:{quantity:2}});
  const cove=await book("Cove family",await slot("Cove sunrise",activity1),20000);
  await book("Estuary group",await slot("Estuary early walk",activity2),9000);
  const intent="pi_synthetic_trend_"+randomUUID();
  const pay=async (record_id:string,amount:number,offset:number)=>{
    const payment=must(await db.from("app_payments").insert({record_id,amount,purpose:offset===0?"deposit":"balance",
      currency:"usd",status:"paid",tender:"stripe",paid_at:day(offset),
      provider_intent:offset===0?intent:null}).select("id").single());
    if(!payment)throw new Error("Synthetic payment was not saved.");
    return payment.id as string;
  };
  const deposit=await pay(cove,5000,0);
  await pay(cove,15000,1);
  const refund=async(event:string,value:number,at:number)=>{
    const body=JSON.stringify({id:event,type:"charge.refunded",created:Date.parse(day(at))/1000,
      data:{object:{amount_refunded:value,payment_intent:intent}}});
    const timestamp=Math.floor(Date.now()/1000);
    const signature="t="+timestamp+",v1="+createHmac("sha256",process.env.STRIPE_WEBHOOK_SECRET!)
      .update(timestamp+"."+body).digest("hex");
    const response=await page.request.post("/api/webhooks/stripe",{data:body,headers:{"stripe-signature":signature}});
    expect(response.ok(),await response.text()).toBeTruthy();
    return (await response.json()).status;
  };
  const event1=randomUUID(),event2=randomUUID();
  expect(await refund(event2,2500,3)).toBe("refunded");
  expect(await refund(event1,1000,2)).toBe("refunded");
  expect(await refund(event2,2500,3)).toBe("duplicate");
  const balance=must(await db.from("app_payments").select("refunded").eq("id",deposit).single());
  expect(balance?.refunded).toBe(2500);
  await signIn(page);
  const path="/api/business-report?"+new URLSearchParams({from:"2027-04-10",through:"2027-04-13",location:site,group:"destination"});
  const response=await page.request.get(path);
  expect(response.ok(),await response.text()).toBeTruthy();
  const report=await response.json();
  const totals=Object.fromEntries(report.metrics.map(({label,value}:{label:string;value:number})=>[label,value]));
  expect(totals).toMatchObject({"Confirmed bookings":2,"Seats offered":10,"Booked value":29000,"Receipts":20000,"Refunds":2500,"Net receipts":17500});
  expect(report.trends).toEqual(expect.arrayContaining([
    expect.objectContaining({period:"2027-04-10",group:"Cove",receipts:5000,refunds:0,booked:0}),
    expect.objectContaining({period:"2027-04-12",group:"Cove",receipts:0,refunds:1000}),
    expect.objectContaining({period:"2027-04-13",group:"Cove",booked:20000,refunds:1500,capacity:5}),
    expect.objectContaining({period:"2027-04-13",group:"Estuary",booked:9000,refunds:0}),
  ]));
  const lastDay=await page.request.get("/api/business-report?from=2027-04-13&through=2027-04-13&location="+site);
  expect(lastDay.ok(),await lastDay.text()).toBeTruthy();
  expect((await lastDay.json()).metrics).toEqual(expect.arrayContaining([expect.objectContaining({label:"Refunds",value:1500})]));
  await page.getByRole("button",{name:"Reports",exact:true}).click();
  await page.getByLabel("From",{exact:true}).fill("2027-04-10");
  await page.getByLabel("Through",{exact:true}).fill("2027-04-13");
  await page.getByLabel("Group trends by").selectOption("destination");
  await page.getByRole("button",{name:"Run report",exact:true}).click();
  await expect(page.getByRole("heading",{name:"Trends by destination",exact:true})).toBeVisible();
  await expect(page.getByRole("cell",{name:"Estuary",exact:true})).toBeVisible();
  const download=page.waitForEvent("download");
  await page.getByRole("button",{name:"Download trend CSV",exact:true}).click();
  expect((await download).suggestedFilename()).toBe("tour-trends.csv");
  await page.screenshot({path:"artifacts/operations-report.png",animations:"disabled",fullPage:true});
});

testWithGuest("trip questions are validated, retained privately, and the guest can save a calendar event",async ({page,guest})=>{
  await signIn(page);
  async function put(draft:Record<string,unknown>) {
    const response=await page.request.post("/api/record",{data:draft});
    expect(response.ok(),await response.text()).toBeTruthy();
    return await response.json() as AppRecord;
  }
  const activity=await put({kind:"activity",title:"Waterfront wildlife tour",status:"active",data:{location:fixture.ids.site,
    public:true,allow_pay_later:true,booking_questions:"Departure pickup | Choice | Required | Pier A, Pier B\nGroup notes | Text | Optional"}});
  const departure=await put({kind:"departure",title:"Waterfront wildlife trip",status:"open",data:{location:fixture.ids.site,activity:activity.id,
    public:true,capacity:3,amount:"65",starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd}});
  const catalog=(await (await guest.request.get("/api/public")).json()).catalog.reservation;
  const schema=catalog.find((row:{id:string})=>row.id===departure.id).detail.booking_question_schema;
  const name="Jamie Calendar Guest";
  const email=uniqueEmail("tour-questions");
  const invalid={requestId:randomUUID(),mode:"reservation",offer:departure.id,name,email,payLater:true,
    data:{quantity:1,booking_question_schema:schema,booking_answers:{q0:"Unavailable pier"}}};
  expect((await guest.request.post("/api/intake",{data:invalid})).status()).toBe(400);
  expect((await guest.request.post("/api/intake",{data:{...invalid,data:{...invalid.data,booking_question_schema:"[]"}}})).status()).toBe(409);
  await guest.goto("/request?mode=reservation&offer="+departure.id);
  await contact(guest,name,email);
  await guest.getByRole("combobox",{name:"Departure pickup"}).selectOption("Pier B");
  await guest.getByRole("textbox",{name:"Group notes"}).fill("Arriving by ferry.");
  await guest.getByRole("checkbox",{name:/^Pay later/}).check();
  await guest.getByRole("group",{name:"Trip questions"}).scrollIntoViewIfNeeded();
  await guest.screenshot({path:"artifacts/trip-booking-questions.png",animations:"disabled",fullPage:true});
  await guest.getByRole("button",{name:"Reserve places",exact:true}).click();
  await expect(guest).toHaveURL(/\/portal\//);
  await expect(guest.getByText(/awaiting operator approval/)).toBeVisible();
  const requestToken=new URL(guest.url()).pathname.split("/").at(-1)!;
  const pending=await (await guest.request.get("/api/portal?token="+requestToken)).json();
  const detail=(await (await page.request.get("/api/workspace")).json()).records.find((row:AppRecord)=>row.id===pending.id) as AppRecord;
  expect(detail.status).toBe("requested");
  await put({id:detail.id,kind:detail.kind,title:detail.title,version:detail.version,status:"confirmed"});
  await guest.reload();
  const calendar=guest.getByRole("button",{name:"Download calendar event",exact:true});
  await expect(calendar).toBeVisible();
  const [download]=await Promise.all([guest.waitForEvent("download"),calendar.click()]);
  expect(download.suggestedFilename()).toBe("tour-reservation.ics");
  const contents=readFileSync(await download.path(),"utf8");
  expect(contents).toContain("DTSTART:"+new Date(departure.starts_at!).toISOString().replace(/[-:]/g,"").replace(".000Z","Z"));
  expect(contents).not.toContain(email);
  expect(contents).not.toContain(name);
  const token=new URL(guest.url()).pathname.split("/").at(-1)!;
  const portal=await (await guest.request.get("/api/portal?token="+token)).json();
  expect(portal.data.booking_answers).toBeUndefined();
  expect((await guest.request.get("/api/workspace")).status()).toBe(401);
  await put({kind:"activity",id:activity.id,title:activity.title,version:activity.version,
    data:{booking_questions:"New pickup text | Text | Required"}});
  await page.goto("/workspace?record="+portal.id);
  await expect(dialog(page).getByText("Pier B",{exact:true})).toBeVisible();
  await expect(dialog(page).getByText("Departure pickup",{exact:true})).toBeVisible();
  await page.goto("/workspace/print?id="+departure.id);
  await expect(page.getByText("Pier B",{exact:false})).toBeVisible();
});

testWithGuest("no-show records attendance after a departure without altering bookings or payments",async ({page,guest})=>{
  await signIn(page);
  const {admin,must}=await import("../../lib/database");
  if(!["127.0.0.1","localhost"].includes(new URL(process.env.NEXT_PUBLIC_SUPABASE_URL??"").hostname))
    throw new Error("This regression uses disposable local Supabase.");
  const db=admin();
  const now=Date.now();
  const past=new Date(now-2*86400000).toISOString(), end=new Date(now-86400000).toISOString();
  const location=fixture.ids.site;
  const departure=randomUUID(),reservation=randomUUID();
  must(await db.from("app_records").insert([
    {id:departure,title:"Harbor morning cruise",kind:"departure",status:"completed",location_id:location,
      starts_at:past,ends_at:end,data:{capacity:3}},
    {id:reservation,title:"Recorded party",kind:"reservation",status:"confirmed",location_id:location,parent_id:departure,
      starts_at:past,ends_at:end,amount_cents:6500,data:{quantity:1,paid_cents:6500}},
  ],{defaultToNull:false}));
  const charge=randomUUID();
  must(await db.from("app_payments").insert({id:charge,record_id:reservation,purpose:"booking",amount:6500,
    status:"paid",currency:"usd",paid_at:past}));
  const body={id:reservation,version:1,noShow:true};
  expect((await guest.request.post("/api/tour/attendance",{data:body})).status()).toBe(401);
  await page.goto("/workspace?record="+reservation);
  await dialog(page).getByRole("button",{name:"Mark as no-show",exact:true}).click();
  await expect(dialog(page).getByText("Marked as no-show",{exact:true})).toBeVisible();
  await page.screenshot({path:"artifacts/departure-no-show.png",animations:"disabled",fullPage:true});
  const saved=must(await db.from("app_records").select("status,data,amount_cents,version").eq("id",reservation).single())!;
  expect(saved).toMatchObject({status:"confirmed",amount_cents:6500,version:2,data:{paid_cents:6500,no_show_at:expect.any(String)}});
  expect(must(await db.from("app_payments").select("status,amount,refunded").eq("id",charge).single()))
    .toEqual({status:"paid",amount:6500,refunded:0});
  await dialog(page).getByRole("button",{name:"Remove no-show mark",exact:true}).click();
  await expect(dialog(page).getByRole("button",{name:"Mark as no-show",exact:true})).toBeVisible();
  expect((await page.request.post("/api/tour/attendance",{data:body})).status()).toBe(409);
});
