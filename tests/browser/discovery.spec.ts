import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { expect, test } from "@playwright/test";
import { admin, integrationsMode, must } from "../../lib/database";

test("published trips remain discoverable beyond the directory and request windows",async ({page})=>{
  expect(integrationsMode()).toBe("demo");
  const db=admin();
  const fixture=JSON.parse(readFileSync("artifacts/demo.json","utf8")) as {unusedAt:string;unusedEnd:string};
  const trip=randomUUID(),privateTrip=randomUUID(),departure=randomUUID(),tier=randomUUID(),addon=randomUUID(),privateAddon=randomUUID();
  const unrelatedLocation=randomUUID(),unrelatedAddon=randomUUID();
  const directory=Array.from({length:251},(_,index)=>({id:randomUUID(),kind:"activity",status:"active",
    title:`Directory tour ${String(index+1).padStart(3,"0")}`,data:{public:true,type:"Tour",destination:"North Quay"}}));
  const cutoffStart=new Date(Date.now()+600000).toISOString();
  const earlier=Array.from({length:250},(_,index)=>({id:randomUUID(),kind:"departure",status:"open",
    title:`Earlier tour departure ${index+1}`,starts_at:cutoffStart,ends_at:fixture.unusedEnd,amount_cents:3000,
    data:{public:true,capacity:8,activity:trip,amount:3000}}));
  const booked:string[]=[];
  try {
    must(await db.from("app_records").insert({id:unrelatedLocation,kind:"location",status:"active",title:"Other landing"}));
    must(await db.from("app_records").insert([...directory,
      {id:trip,kind:"activity",status:"active",title:"Quayside evening rental",data:{public:true,type:"Rental",destination:"South Quay",
        booking_cutoff_minutes:60,description:"Collect your paddleboard at the south landing.",itinerary:"Meet at the ramp, then paddle along the shoreline."}},
      {id:privateTrip,kind:"activity",status:"active",title:"Private rental",data:{public:false,type:"Rental",destination:"Private Cove"}},
    ]));
    must(await db.from("app_records").insert([...earlier,{id:departure,kind:"departure",status:"open",title:"South Quay rental departure",
      starts_at:fixture.unusedAt,ends_at:fixture.unusedEnd,amount_cents:5450,
      data:{public:true,capacity:8,activity:trip,amount:4500,tax_percent:10,fees:500}}]));
    must(await db.from("app_records").insert([
      {id:tier,kind:"ticket_tier",status:"active",title:"Rental traveler",amount_cents:4600,data:{public:true,activity:trip,amount:4600}},
      {id:addon,kind:"addon",status:"active",title:"Dry bag",amount_cents:850,data:{public:true,activity:trip,amount:850}},
      {id:privateAddon,kind:"addon",status:"active",title:"Private option",amount_cents:950,data:{public:true,activity:privateTrip,amount:950}},
      {id:unrelatedAddon,kind:"addon",status:"active",title:"Other landing bag",location_id:unrelatedLocation,
        amount_cents:950,data:{public:true,activity:trip,amount:950}},
    ]));

    await page.goto("/trips?destination=North+Quay&type=Tour&page=11");
    await expect(page.getByRole("link",{name:"Directory tour 251"})).toBeVisible();
    await expect(page.getByRole("link",{name:"Previous page"})).toBeVisible();
    await expect(page.getByRole("link",{name:"Next page"})).toHaveCount(0);
    await page.goto("/trips?destination=South+Quay&type=Rental");
    await expect(page.getByRole("link",{name:"Quayside evening rental"})).toBeVisible();
    await expect(page.getByRole("link",{name:"Private rental"})).toHaveCount(0);
    expect((await page.request.get("/trips/"+privateTrip)).status()).toBe(404);
    expect((await page.request.get("/trips/"+randomUUID())).status()).toBe(404);
    expect((await page.request.get("/trips/invalid")).status()).toBe(404);

    await page.getByRole("link",{name:"Quayside evening rental"}).click();
    await expect(page).toHaveTitle("Quayside evening rental | Tour Booking");
    await expect(page.getByRole("heading",{name:"Quayside evening rental"})).toBeVisible();
    await expect(page.getByText("$45.00",{exact:false})).toBeVisible();
    await expect(page.getByText("$54.50",{exact:false})).toHaveCount(0);
    for (const width of [390,1360]) {
      await page.setViewportSize({width,height:840});
      expect(await page.evaluate(()=>document.documentElement.scrollWidth)).toBe(width);
      await page.screenshot({path:`artifacts/published-trip-${width}.png`,animations:"disabled",fullPage:true});
    }
    const path="/trips/"+trip;
    await page.getByRole("link",{name:"Book",exact:true}).click();
    await expect(page.getByRole("radio",{name:/South Quay rental departure/})).toBeChecked();
    await page.getByRole("spinbutton",{name:/Rental traveler/}).fill("1");
    await page.getByRole("checkbox",{name:/Dry bag/}).check();
    const submit=async (button:string) => {
      await page.getByLabel("Name",{exact:true}).fill("Synthetic catalogue guest");
      await page.getByLabel("Email",{exact:true}).fill(`discovery-${randomUUID()}@example.test`);
      const receipt=page.waitForResponse(response=>new URL(response.url()).pathname==="/api/intake" && response.request().method()==="POST");
      await page.getByRole("button",{name:button,exact:true}).click();
      const response=await receipt;
      expect(response.status()).toBe(201);
      booked.push((await response.json()).id);
      await expect(page).toHaveURL(/\/portal\//);
    };
    await submit("Reserve places");
    await expect(page.getByRole("button",{name:/Pay for booking.*64\.95/})).toBeVisible();
    await page.goto(path);
    await page.getByRole("link",{name:"Ask about this trip"}).click();
    await expect(page.getByRole("radio",{name:/Quayside evening rental/})).toBeChecked();
    await page.getByLabel("Question",{exact:true}).fill("Where should I collect the paddleboard?");
    await submit("Send enquiry");

    const raw=await page.request.get(path,{headers:{"User-Agent":"Twitterbot"}});
    const output=await raw.text();
    expect(output).toContain('content="noindex, nofollow"');
    expect(output).toContain('property="og:title" content="Quayside evening rental | Tour Booking"');
    const catalog=await (await page.request.get("/api/public",{params:{mode:"reservation",offer:departure}})).json();
    expect(catalog.options.map((item:{id:string})=>item.id).sort()).toEqual([addon,tier].sort());
    const request=await page.request.get("/request");
    expect(request.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    expect((await (await page.request.get("/robots.txt")).text())).not.toContain("Sitemap:");
    expect((await (await page.request.get("/sitemap.xml")).text())).not.toContain("<loc>");

    if (existsSync(".next/BUILD_ID")) {
      const probe=createServer().listen(0,"127.0.0.1");
      await once(probe,"listening");
      const address=probe.address();
      if (!address||typeof address==="string") throw new Error("No loopback test address.");
      const port=address.port;
      const released=once(probe,"close");
      probe.close();
      await released;
      const origin="https://catalog.example.com";
      const server=spawn(process.execPath,["node_modules/next/dist/bin/next","start","--hostname","127.0.0.1","--port",String(port)],{
        stdio:"ignore",env:{...process.env,NODE_ENV:"production",APP_URL:origin,INTEGRATIONS_MODE:"disabled",PUBLIC_INDEXING:"enabled",VERCEL_ENV:"production"},
      });
      const local=`http://127.0.0.1:${port}`;
      try {
        await expect.poll(async()=>fetch(local+"/robots.txt").then(response=>response.status).catch(()=>0)).toBe(200);
        const robots=await (await fetch(local+"/robots.txt")).text();
        expect(robots).toContain("Sitemap: "+origin+"/sitemap.xml");
        expect(robots).not.toContain("Disallow:");
        const sitemap=await (await fetch(local+"/sitemap.xml")).text();
        for (const url of ["/","/trips",path,"/trips/"+directory[250].id]) expect(sitemap).toContain(`<loc>${origin}${url}</loc>`);
        for (const excluded of [privateTrip,"/portal","/workspace","/sign-in","/request","/embed","?page="])
          expect(sitemap).not.toContain(excluded);
        const indexed=await (await fetch(local+path,{headers:{"User-Agent":"Twitterbot"}})).text();
        expect(indexed).toContain(`<link rel="canonical" href="${origin}${path}"`);
        expect(indexed).toContain('content="index, follow"');
        expect(indexed).toContain('property="og:title" content="Quayside evening rental | Tour Booking"');
        const structured=indexed.match(/<script type="application\/ld\+json">(.*?)<\/script>/)?.[1];
        expect(JSON.parse(structured??"null")).toMatchObject({name:"Quayside evening rental",url:origin+path});
        const filtered=await (await fetch(local+"/trips?destination=South+Quay",{headers:{"User-Agent":"Twitterbot"}})).text();
        expect(filtered).toContain('content="noindex, nofollow"');
        for (const utility of ["/request","/sign-in","/workspace","/embed?location="+randomUUID()])
          expect((await fetch(local+utility,{redirect:"manual"})).headers.get("x-robots-tag")).toBe("noindex, nofollow");
      } finally {
        if (server.exitCode===null && server.signalCode===null) {
          const exited=once(server,"exit");
          server.kill();
          await exited;
        }
      }
    } else test.info().annotations.push({type:"verification",description:"Run npm run build to exercise production indexing in this test."});
  } finally {
    if (booked.length) {
      const contacts=must(await db.from("app_records").select("customer_id").in("id",booked))??[];
      must(await db.from("app_messages").delete().in("record_id",booked));
      must(await db.from("app_records").delete().in("id",booked));
      const ids=contacts.flatMap(row=>row.customer_id?[row.customer_id]:[]);
      if (ids.length) must(await db.from("app_records").delete().in("id",ids));
    }
    must(await db.from("app_records").delete().in("id",[departure,tier,addon,privateAddon,unrelatedAddon]));
    for (const rows of [earlier,directory]) {
      for (let start=0;start<rows.length;start+=100) must(await db.from("app_records").delete().in("id",rows.slice(start,start+100).map(row=>row.id)));
    }
    must(await db.from("app_records").delete().in("id",[trip,privateTrip,unrelatedLocation]));
  }
});
